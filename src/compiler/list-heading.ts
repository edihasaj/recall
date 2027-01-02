/** What Recall gives at the start of a session can be found again in the conversation by these words. */
export const LIST_IS_ABOUT = ": what the user has told you about ";
export const FINISHED_LATELY = "Finished lately, as agents reported it at the end of their work.";

export const isGivenAtStart = (text: string): boolean => text.includes(LIST_IS_ABOUT) || text.includes(FINISHED_LATELY);
