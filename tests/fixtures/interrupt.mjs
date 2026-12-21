// Node's child.kill('SIGINT') terminates a Windows child instead of delivering
// its JS signal handler. Exercise that handler through this test-only IPC channel.
process.on("message", (message) => {
  if (message !== "test:SIGINT") return;
  process.disconnect();
  process.emit("SIGINT");
});
