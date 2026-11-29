import * as Models from "./Models.js";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about Amazon Bedrock, from #1592's reading of AWS's pages: an IAM
 * user's long-term access key and the region its calls go to, sealed together as typed; the
 * permissions a call needs, the default project's among them, since Patchy names none; budgets
 * that only alert unless a budget action applies a policy; and retention that is the account's.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "bedrock", label: "Amazon Bedrock", mark: "AWS" },
  connect: {
    getIt: {
      title: "Make an IAM user for Patchy",
      steps: [
        "In AWS, make an IAM user for Patchy, turn on access to the models you want in Bedrock, and make it a long-term access key: a temporary key from AWS STS needs a session token Patchy doesn't take. Give the user these permissions:"
      ],
      list: [
        "bedrock:InvokeModel on the models or inference profiles, in a cross-Region profile's destination Regions too, and on the account's default project",
        "bedrock:ListFoundationModels",
        "bedrock:ApplyGuardrail, if the account or organization enforces a guardrail"
      ],
      // The frame draws the note after the list, so it closes the step where the key is made.
      note: "Calls spend on this account, and Patchy sets no spend ceiling. An AWS budget only alerts, unless a budget action applies an IAM policy or SCP once it passes a threshold; calls are then refused."
    },
    paste: {
      title: "Paste its region and access key",
      fields: [
        {
          kind: "text",
          name: "region",
          field: "region",
          label: "Region",
          hint: "Its code, such as us-east-1, never a host. Regions outside amazonaws.com aren't supported.",
          maxlength: 32,
          mono: true,
          exact: true,
          width: "sm"
        },
        {
          kind: "text",
          name: "accessKeyId",
          field: "accessKeyId",
          label: "Access key id",
          maxlength: 128,
          mono: true,
          exact: true,
          width: "md"
        },
        {
          kind: "secret",
          name: "secretAccessKey",
          field: "secretAccessKey",
          label: "Secret access key",
          hint: "Encrypted with the region and key id, and never shown again.",
          autocomplete: "new-password"
        }
      ]
    },
    once: {
      reads: "its models' answers",
      devReads: true,
      cannot: ["Nothing sent to a model, or answered, is kept by Patchy"],
      caveat:
        "The account's own data policy applies: AWS says retention depends on the account or project configuration and the model's own policy, and a cross-Region inference profile may store inputs and outputs in opt-in Regions for abuse detection."
    },
    checks: false
  },
  // Sealed as typed, whatever it holds: the store refuses a region, key id or secret not in AWS's form.
  credentials: (form) =>
    Models.bedrockCredentials({
      region: (form.region ?? "").trim(),
      accessKeyId: (form.accessKeyId ?? "").trim(),
      secretAccessKey: (form.secretAccessKey ?? "").trim()
    }),
  // A model whose card gives no in-Region endpoint is called by an inference profile's id.
  model: {
    label: "Model",
    hint: "A model's id, or the inference profile id its model card gives, such as one starting us., eu. or global., which newer models need."
  }
};
