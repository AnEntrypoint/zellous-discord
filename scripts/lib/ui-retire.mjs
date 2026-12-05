import assert from "node:assert/strict";
import { playwriter } from "../playwriter.mjs";
import { APP_READY, pageGuardMs, until } from "./wait.mjs";

const URL = "https://anentrypoint.github.io/zellous/nostr-chat/";

export async function retireBrowserPosts(pubkey, ids) {
  assert.ok(/^[0-9a-f]{64}$/.test(pubkey) && ids.length > 0 && ids.every((id) => /^[0-9a-f]{64}$/.test(id)), "nothing valid to retire");
  const js = "(async function(){/*zdbPost*/var w=window.__zellous.wireweave;if(!w||!w.auth||!w.pool)return 'no wireweave';if(w.auth.pubkey!==" + JSON.stringify(pubkey) + ")return 'other identity';var s=await w.auth.sign({kind:5,created_at:Math.floor(Date.now()/1000),tags:" + JSON.stringify(ids.map((id) => ["e", id])) + ",content:'test post removed'});/*zdbGuard=" + String(pageGuardMs(5000)) + "*/var seen=false;w.pool.publish(s);w.pool.subscribe('zdb-retire-'+s.id,[{ids:[s.id]}],function(){seen=true});var from=Date.now();while(!seen&&Date.now()-from<" + String(pageGuardMs(5000)) + "){await new Promise(function(r){setTimeout(r,250)})}return seen?'retired':'removal not served by any relay'})()";
  const run = await playwriter(["url=" + URL, until("app ready", APP_READY + "&&!!window.__zellous.wireweave.auth.pubkey", 9000)].join("\n"), "eval=" + js);
  assert.equal(run.evalValues.at(-1), "retired", "the browser could not retire its test posts: " + String(run.evalValues.at(-1)));
}
