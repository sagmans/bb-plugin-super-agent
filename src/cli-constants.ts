/**
 * Command, option, and usage string constants for the `bb super-agent` operator
 * CLI (`src/cli.ts`).
 */

export const CLI_NAME = "super-agent";
export const CLI_COMMAND_STATUS = "status";
export const CLI_COMMAND_NEW = "new";
export const CLI_COMMAND_ARCHIVE = "archive";
export const CLI_COMMAND_UNARCHIVE = "unarchive";
export const CLI_COMMAND_SHOW = "show";
export const CLI_COMMAND_CLOSE = "close";
export const CLI_COMMAND_RETRY = "retry";
export const CLI_COMMAND_RESET_CONTEXT = "reset-context";
export const CLI_JSON_FLAG = "--json";
export const CLI_STATUS_USAGE = `bb ${CLI_NAME} ${CLI_COMMAND_STATUS} [${CLI_JSON_FLAG}]`;
