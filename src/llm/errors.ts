/** Credentials are missing or the own settings cannot be used. */
export class LlmCredentialError extends Error {}
/** The server refused this message (for example 400), or cut the answer to it off. The message is at fault. */
export class LlmRequestError extends Error {}
/** The server cannot be used now: no connection, too slow, or refused for a reason that is not the message. */
export class LlmUnavailableError extends Error {}
