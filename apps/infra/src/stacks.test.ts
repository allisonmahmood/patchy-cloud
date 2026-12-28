/**
 * The stacks as CloudFormation sees them, synthesized offline: no account,
 * credentials or lookups. The snapshot pins every security group and rule,
 * so a change to who can reach what shows up in review; the other cases pin
 * what the server and the fleet rely on.
 */
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { expect, it } from "vitest";
import { AppStack } from "./AppStack.js";
import { BaseStack } from "./BaseStack.js";

const app = new App();
const alertEmails = ["alerts@example.com"];
const baseStack = new BaseStack(app, "base", { environment: "production", alertEmails });
const appStack = new AppStack(app, "app", {
  environment: "production",
  domain: "cloud.example.com",
  certificateArn: "arn:aws:acm:us-east-1:000000000000:certificate/example",
  alertEmails,
  revision: "0123456789abcdef0123456789abcdef01234567",
  imageDigest: `sha256:${"0".repeat(64)}`,
  secretSlot: "b",
  base: baseStack,
  previous: {
    revision: "89abcdef0123456789abcdef0123456789abcdef",
    execTaskDefinition:
      "arn:aws:ecs:us-east-1:000000000000:task-definition/patchy-production-exec:7",
    secretSlot: "a"
  }
});
const base = Template.fromStack(baseStack);
const template = Template.fromStack(appStack);

it("pins every security group and rule, and closes egress everywhere but the hosts", () => {
  const groups = template.findResources("AWS::EC2::SecurityGroup");
  // Without inline egress, AWS gives a group its default allow-all egress.
  for (const [id, group] of Object.entries(groups))
    expect(group.Properties.SecurityGroupEgress, id).toBeDefined();
  expect({
    ...groups,
    ...template.findResources("AWS::EC2::SecurityGroupIngress"),
    ...template.findResources("AWS::EC2::SecurityGroupEgress")
  }).toMatchSnapshot();
});

it("keeps a reader's stream and its subscription requests on one host", () => {
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", {
    HealthCheckPath: "/healthz",
    // The load balancer's own cookie: it rides every request from the browser, not one path.
    TargetGroupAttributes: Match.arrayWith([
      { Key: "deregistration_delay.timeout_seconds", Value: "90" },
      { Key: "stickiness.enabled", Value: "true" },
      { Key: "stickiness.type", Value: "lb_cookie" },
      { Key: "stickiness.lb_cookie.duration_seconds", Value: "86400" }
    ])
  });
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
    LoadBalancerAttributes: Match.arrayWith([
      { Key: "routing.http2.enabled", Value: "true" },
      { Key: "idle_timeout.timeout_seconds", Value: "3600" }
    ])
  });
});

it("passes the Host a client sent through to the hosts, for Patchy MCP's door to check", () => {
  template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
    LoadBalancerAttributes: Match.arrayWith([
      { Key: "routing.http.preserve_host_header.enabled", Value: "true" }
    ])
  });
});

it("rolls hosts out beside the promoted release, back if they cannot start, and exec with no AWS identity", () => {
  // Until promotion the new hosts launch and manage the promoted revision's tasks too.
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-host",
    ContainerDefinitions: [
      Match.objectLike({
        Environment: Match.arrayWith([
          {
            Name: "EXECUTION_PREVIOUS_DEPLOYMENT_REVISION",
            Value: "89abcdef0123456789abcdef0123456789abcdef"
          },
          {
            Name: "ECS_EXEC_PREVIOUS_TASK_DEFINITION",
            Value: "arn:aws:ecs:us-east-1:000000000000:task-definition/patchy-production-exec:7"
          }
        ]),
        Secrets: Match.arrayWith([
          {
            Name: "EXECUTION_MANAGEMENT_PREVIOUS_SECRET",
            ValueFrom: { "Fn::Join": ["", [Match.anyValue(), ":a::"]] }
          }
        ])
      })
    ]
  });
  // At MaximumPercent 200, four hosts' company pools must fit Neon's connection limit.
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-host",
    ContainerDefinitions: [
      Match.objectLike({
        Environment: Match.arrayWith([{ Name: "PATCHY_COMPANY_DB_MAX_BACKENDS", Value: "64" }])
      })
    ]
  });
  template.hasResourceProperties("AWS::ECS::Service", {
    DesiredCount: 2,
    DeploymentConfiguration: {
      DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      MinimumHealthyPercent: 100,
      MaximumPercent: 200
    }
  });
  template.hasResource("AWS::ECS::TaskDefinition", {
    // Replaced revisions stay runnable for hosts still on the previous release.
    UpdateReplacePolicy: "Retain",
    Properties: {
      Family: "patchy-production-exec",
      TaskRoleArn: Match.absent(),
      ContainerDefinitions: [
        Match.objectLike({
          Name: "exec",
          User: "0",
          Environment: Match.absent(),
          Secrets: Match.absent()
        })
      ]
    }
  });
});

it("gives hosts a vCPU and full company boxes half, and the fleet 24 vCPU with three full spares", () => {
  // The account's Fargate vCPU quota must cover these (docs/OPERATIONS.md, Production).
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-host",
    Cpu: "1024",
    Memory: "2048"
  });
  // The size the fleet calls a full box and launches without naming: `TaskProvider.full`.
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-exec",
    Cpu: "512",
    Memory: "1024"
  });
  // A small box overrides the task's size at launch, which a container-level size would refuse.
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-exec",
    ContainerDefinitions: [Match.objectLike({ Cpu: Match.absent(), Memory: Match.absent() })]
  });
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-host",
    ContainerDefinitions: [
      Match.objectLike({
        Environment: Match.arrayWith([
          {
            Name: "PATCHY_LIMITS_JSON",
            Value: JSON.stringify({ "execution.fleet.budget": 24, "execution.pool.spares": 3 })
          }
        ])
      })
    ]
  });
});

it("pins hosts' and company boxes' open files, and leaves Bun's outbound requests at its own", () => {
  // Bun's outbound limit stays its default until it is measured on the deployed task size
  // (docs/OPERATIONS.md, Models).
  for (const family of ["patchy-production-host", "patchy-production-exec"])
    template.hasResourceProperties("AWS::ECS::TaskDefinition", {
      Family: family,
      ContainerDefinitions: [
        Match.objectLike({
          Ulimits: [{ Name: "nofile", SoftLimit: 65535, HardLimit: 65535 }]
        })
      ]
    });
  template.hasResourceProperties("AWS::ECS::TaskDefinition", {
    Family: "patchy-production-host",
    ContainerDefinitions: [
      Match.objectLike({
        Environment: Match.not(
          Match.arrayWith([Match.objectLike({ Name: "BUN_CONFIG_MAX_HTTP_REQUESTS" })])
        )
      })
    ]
  });
});

it("lets only this repository's production environment assume the deploy role", () => {
  base.hasResourceProperties("AWS::IAM::Role", {
    RoleName: "patchy-production-deploy",
    AssumeRolePolicyDocument: {
      Statement: [
        Match.objectLike({
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
              "token.actions.githubusercontent.com:sub":
                "repo:allisonmahmood@20662394/patchy-cloud@1347287974:environment:production"
            }
          }
        })
      ]
    }
  });
});

it("emails a forecast past $300 a month and another past $600 before credits, from two budgets", () => {
  base.resourceCountIs("AWS::Budgets::Budget", 2);
  for (const [name, amount] of [
    ["patchy-monthly", 300],
    ["patchy-monthly-600", 600]
  ] as const)
    base.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: {
        BudgetName: name,
        BudgetType: "COST",
        TimeUnit: "MONTHLY",
        BudgetLimit: { Amount: amount, Unit: "USD" },
        CostTypes: { IncludeCredit: false }
      },
      NotificationsWithSubscribers: [
        {
          Notification: {
            NotificationType: "FORECASTED",
            ComparisonOperator: "GREATER_THAN",
            Threshold: 100,
            ThresholdType: "PERCENTAGE"
          },
          Subscribers: [{ SubscriptionType: "EMAIL", Address: "alerts@example.com" }]
        }
      ]
    });
});

it("leaves the host secret to a person and generates the management secret once", () => {
  base.hasResourceProperties("AWS::SecretsManager::Secret", {
    Name: "patchy/production/host",
    SecretString: Match.absent(),
    GenerateSecretString: Match.absent()
  });
  base.hasResourceProperties("AWS::SecretsManager::Secret", {
    Name: "patchy/production/fleet-management",
    GenerateSecretString: Match.objectLike({ GenerateStringKey: "a" })
  });
});
