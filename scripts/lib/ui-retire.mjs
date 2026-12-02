import assert from "node:assert/strict";
import { playwriter } from "../playwriter.mjs";

const URL = "https://anentrypoint.github.io/zellous/nostr-chat/";

export async function retireBrowserPosts(pubkey, ids) {
  assert.ok(/^[0-9a-f]{64}$/.test(pubkey) && ids.length > 0 && ids.every((id) => /^[0-9a-f]{64}$/.test(id)), "nothing valid to retire");
  const js = "(async function(){var w=window.__zellous.wireweave;if(!w||!w.auth||!w.pool)return 'no wireweave';if(w.auth.pubkey!==" + JSON.stringify(pubkey) + ")return 'other identity';var s=await w.auth.sign({kind:5,created_at:Math.floor(Date.now()/1000),tags:" + JSON.stringify(ids.map((id) => ["e", id])) + ",content:'test post removed'});w.pool.publish(s);await new Promise(function(r){setTimeout(r,6000)});return 'retired'})()";
  const run = await playwriter(["url=" + URL, "wait=9000"].join("\n"), "eval=" + js);
  assert.equal(run.evalValues.at(-1), "retired", "the browser could not retire its test posts: " + String(run.evalValues.at(-1)));
}
