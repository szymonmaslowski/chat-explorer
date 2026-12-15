// A runner stand-in that ignores the request to stop, as the one left over on 15 Dec did. It writes
// the id the daemon gave it to its log.
console.log(process.env.CHAT_EXPLORER_RUNNER_ID);
process.on('SIGTERM', () => {});
setInterval(() => {}, 1_000);
