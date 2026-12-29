import { constants, openSync } from "node:fs";

/** Opens a file whose place somebody else has named. A pipe there would hold the hook until somebody writes into it. */
export const openWithoutWaiting = (path: string): number => openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
