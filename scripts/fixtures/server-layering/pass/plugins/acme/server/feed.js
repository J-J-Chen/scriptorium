import fs from "node:fs";

export function readFeed(file = "feed.json") {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}
