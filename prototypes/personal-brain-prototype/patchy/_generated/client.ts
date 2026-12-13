import { createServerClient, isHandlerError as guard, keepTabInModals } from "patchy/client";
import type { HandlerErrorGuard } from "patchy/client";
import type { ServerModules } from "./server.js";
export { isPatchyError } from "patchy/client";

// Tab stays inside the page's open modal dialog.
keepTabInModals();

export const patchy = createServerClient<ServerModules>();
export const isHandlerError: HandlerErrorGuard<ServerModules> = guard;
export default patchy;
