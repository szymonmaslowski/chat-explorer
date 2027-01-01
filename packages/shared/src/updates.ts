// Where the terminal session posts work no user message asked for. It is told in the add_message
// tool and in its skill; the runner's forks don't post with add_message, so their prompt leaves it
// out.
export const updateRule =
  "Post work done without a user message to answer, such as a timer or a finished background task, and work about another fork, with add_message kind 'update' into the fork the work was about, so that fork gets its own message.";

// How the terminal session sends more than one part of an answer, in the add_message tool and in its
// skill alike. The 30 s is answer-parts.ts's partCutAfterMs.
export const furtherPartRule =
  "After answering, you may call add_message again with the same inReplyTo, for a progress report or a final report: the parts join one answer while the user hasn't read it and less than 30 s passed since the last part, and otherwise become a new answer.";

// How many forks, besides the main fork, the turn-end hook posts one turn's work to.
export const maxNamedForks = 5;
