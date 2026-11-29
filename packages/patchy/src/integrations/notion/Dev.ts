import { NotionOperations } from "@patchy/integrations/dev";
export const handlers = NotionOperations.devHandlers;

export { noFixturePaths as fixturePaths, noFixtures as prepare } from "../../integrationDev.js";
