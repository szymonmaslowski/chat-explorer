// What the request tools tell Claude, the same for a fork's tools and the terminal's.

const waits =
  'It waits for the user to approve it on a card in this conversation and returns at once with the request id; nothing runs until then. The requests you make in one turn join one card. You learn the outcome at the start of your next turn.';

// Writing notes and changing the board are requests for every fork.
export const noteRequestNote =
  "It waits for the user's approval on a card in this conversation and returns at once, unless this fork's Autonomous setting lets it run now; the result's status says which (waiting for approval, done or failed). Requests you make in one turn join one card.";

export const requestToolDescriptions = {
  request_fork: `Ask to start a new fork of this chat for a piece of work: a title, the brief, and its settings. The brief is the fork's first message, written as the user would write it; say there what to do and how to report back. coding gives it a container with a shell and its own workspace, for code or for research with command-line tools; hosts, registries and credentials say what that container may reach. The result names the new fork's id, so you can name it in later requests before it exists: a message, a settings change or a board move. Those join the same card and run after the fork on approval, even when the Autonomous setting would run them at once. A fork under this one starts after your answer to this turn: approved before you finish answering, or allowed by the Autonomous setting, it starts when this turn ends (status "starts when this turn ends"). ${waits}`,
  request_message: `Ask to send a message to another fork of this chat, as from the main fork. ${waits}`,
  request_fork_settings: `Ask to change settings of a fork of this chat: its title, whether it is aware of the chat's other forks, coding, the model, hosts, registries, credentials and its Brief instructions. Settings left out stay as they are. ${waits}`,
  request_fork_archive: `Ask to archive a fork of this chat, or with archived false to restore an archived one. Ask only when the user asked for it. Archiving covers that fork alone: the forks below it stay as they are. It fails for the main fork, and for a fork that is answering, waiting to answer, or has a queued message. A message the fork got but hasn't started answering stays unanswered until the fork is restored, so don't archive a fork you just messaged. ${waits}`,
} as const;

export type RequestToolName = keyof typeof requestToolDescriptions;

export const requestToolFields = {
  title: 'A short title for the fork, shown on the map',
  brief: "The fork's first message: what to do, as the user would write it",
  parentForkId: 'The fork to branch from; this fork by default',
  baseMessageId:
    "A message on that fork's path to branch after; its newest message by default (for this fork, the newest when the user approves)",
  aware: "Whether the fork hears about the chat's other forks; true by default for a new fork",
  coding: 'A container with a shell and a workspace; off by default',
  model: "sonnet or opus; null or left out follows the chat's model",
  hosts: 'host:port entries the container may reach, such as api.example.com:443',
  registries: 'Package registries the container may reach: github, npm, pypi, rust, go',
  archived: 'true, the default, archives the fork; false restores it',
  credentials:
    "Names of credentials from the runner's config; the fork can read a credential it is given",
  briefInstructions:
    "The user's own rules for how the fork writes its Brief, on top of the chat's, which they win over where they differ; only when the user asked for them. An empty text removes them",
} as const;
