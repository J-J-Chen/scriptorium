import net from "node:net";

const DEFAULTS = { socket: "daemon.sock", backlog: 8 };

export function main(argv = process.argv.slice(2)) {
  const server = net.createServer();
  return { server, argv, ...DEFAULTS };
}
