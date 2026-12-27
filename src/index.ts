import { matchMaker } from "colyseus";
import { server } from "./app.config";

const port = Number(process.env.PORT || 2567);

async function main() {
  // Open the one lobby before accepting connections, so the first visitors
  // after a restart (often several reconnecting at once) all find it there.
  await matchMaker.onReady;
  await matchMaker.createRoom("race_room", {});
  await server.listen(port);
  console.log(`Listening on ws://localhost:${port}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
