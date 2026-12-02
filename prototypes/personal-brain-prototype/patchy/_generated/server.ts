import type config from "../../patchy.config.js";
import { bindServer } from "patchy/server";
import type { QueryBuilder, MutationBuilder, ActionBuilder, QueryContext as BoundQueryContext, MutationContext as BoundMutationContext, ActionContext as BoundActionContext, ReadOnlyActionContext as BoundReadOnlyActionContext } from "patchy/server";

export type ServerModules = {  };
type Shared = {  };
type Connections = {  };
const builders = bindServer<typeof config, ServerModules, Shared, Connections>();
export const query: QueryBuilder<typeof config, Shared> = builders.query;
export const mutation: MutationBuilder<typeof config> = builders.mutation;
export const action: ActionBuilder<typeof config, ServerModules, Shared, Connections> = builders.action;
export type QueryContext = BoundQueryContext<typeof config, Shared>;
export type MutationContext = BoundMutationContext<typeof config>;
export type ActionContext = BoundActionContext<typeof config, ServerModules, Shared, Connections>;
export type ReadOnlyActionContext = BoundReadOnlyActionContext<typeof config, ServerModules, Shared, Connections>;
export { HandlerError, t } from "patchy/server";
