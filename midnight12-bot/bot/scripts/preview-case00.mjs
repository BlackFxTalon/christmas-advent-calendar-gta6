// node scripts/preview-case00.mjs — offline preview with the same handler and assets as the bot.
import { readFileSync, writeFileSync } from "node:fs";
import { memoryBox } from "../case00-store.mjs";

const read = path => readFileSync(new URL(path, import.meta.url));
const template = read("./case00.template.html").toString();
const handler = read("../case00.mjs").toString().replaceAll("export ", "");
const media = {};
for (const [file, type] of [["case-00-letter.png", "image/png"], ["case-00-melody.mp4", "video/mp4"]]) {
  const name = "public/evidence/" + file;
  media[name] = "data:" + type + ";base64," + read("../../" + name).toString("base64");
}
writeFileSync(new URL("../../../docs/case00-local.html",import.meta.url),
  template.replace("/* MODULE */", () => handler + "\n" + memoryBox.toString() + "\nconst media=" + JSON.stringify(media) + ";"));
