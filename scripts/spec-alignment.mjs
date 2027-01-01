import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const docs = ["docs/SPEC_ALIGNMENT.md", "docs/PROTOCOL.md", "docs/RESEARCH.md", "docs/LIVE_PIN_DIFF.md", "AGENTS.md", "README.md"];
const texts = new Map(docs.map(function(file) { return [file, readFileSync(file, "utf8")]; }));
const all = [...texts.values()].join(String.fromCharCode(10));
const needles = [
  "b4540827433394a7e7649ad30f57150b8f8fe2d0",
  "b3f821e0c819ae2810ca076521680c0745fdbd21",
  "a993f16538d065a7ec187e1a6c8006fec2f0d84b",
  "e933ad89054a0d41ad14f1d6adbaf90ca7847f8a",
  "0df917d6f65af141bfd19747f218fc901e274f05",
  "dbb2d714976c02e28ec7824494b2d51777632bf7",
  "548a18c12f165045a10bf90c24f4742b2e471ccd",
  "00f13e1b9ec1de6046553075d6b7ccacf31bc7e0",
  "d4405dc3ef3f6659043bb0739013970684fca1cc",
  "c41aae47e263d591964c7170da27bcb0cbb278ca",
  "65a0a87f4d31804e364d2445894648b5efd1b20c",
  "3ca1e29481ce16431489e695fb8f6b309cbb4070",
  "602980cb883fe7287c009d59fd9449e8cb39043b",
  "fd76fc3d930bf6f08609617563eff8c4528ebb21",
  "315f6e459172854e61331ec388b634453a844a87",
  "b3f48f7da6f5ab9c2a51db12214dd517fa2d26a3",
  "ba72da80f4def6bd86e96f2817e06d72a126d755",
  "7a8c6701c43faf084bf321f2c4fc4e39dcf25824",
  "fcc3ccb32b657c59b7053a0b5a0bd69ba105f8ee",
  "3de75cbc350616aa433ce2ddb9d3498f89cdd549",
  "ccdde0c2987db9f38a4e0fab17dfc5636b8cc185",
  "728c18096641d80b95befda68aed76339cae4113",
  "fec5960ab1d2832a01830ceec5328f04ffb4cb13",
  "7fbf8ae5242ebcb82561253b739345adc793a14b",
  "11040fded239147c80974efa348f648d906eb2bc",
  "5067e43989eedf58de8b5f0eb286255a32bd8c37",
  "55918ea0a13db5266bba02bad394360c7f3df2fa",
  "372e2120a1350c17d51895af45aaee5cbffb465d",
  "e45a83852ac6dd0ed2dd6ac50cbcf5dc8612b2eb",
  "1402722ce6cf2bb279e89d81f72c1730c05a7533",
  "1476f679af4fa5fcd729fdff01b9193b4acd334b",
  "e6e488f09176b9d997164cefa634b2d736d5fffb",
  "b9dad1c885e26b65e8c3dbf42fca2023ac5a2eba",
  "bc78bd69d5a7693efa7a7ab7c1335b1ee0bf9375",
  "7afb1353b4280d2b89668bdec36080a5b28a029d",
  "39c8414a97eed40681a933b02aa7e14dc42e23d6",
  "f01407befd317232463b0b310e8a826c76230d53",
  "b456421b2ad1dc90ac2a9aba2cb57d051ca2851c",
  "dfc2074b775896cdb143ae1b918e571a72c838d4",
  "006e1ce19e02d28bf3b9b5ad85cf21039db40279",
  "5deffcef4d75f4f784ceda7dd0dd5793d9f39709",
  "2db0ef9314d01d45e9d85c16d0722fc800c021fa",
  "dfb8d57cb65eea3c55a73f2a1dd82853c77780c5",
  "35a3c8d5c4502d257cf8042214c2d1c2a3a764ee",
  "08c4e38c8ea4e8586cd8bd58cb4f70ff1f49c345",
  "3dd5cab296664a89695bca9b39c8401c72e4d98c",
  "3424cff1a04052379b65a55abc93f656d0316501",
  "22b3596b1d70399e14118f0d58fae3c3194d0465",
  "924055be955051caeef8efdec1ba05f01ab6db4f",
  "55c396bb00e7046483c6f9ffa6631e3cccace6ea",
  "d9dd4256ade760fed7fbe81e1ded410e86a44764",
  "17fa5164378bbd35e40f4c772632e69678a29e4f",
  "3dc718420a914016cd85871d2a1632375f92eaac",
  "2f78cc3d3d35d370ebd57f209470d2c9eeee7c40",
  "e5eb685819b4585081808017d2b908d85185724d",
  "e92fd8cd9b3291d7c186798fe15120f8ceb91d2f",
  "53f42d80fa9eb87f8e358d379c8b9a8c0a26cf96",
  "37112639263ec095c37e95caf31111b97db8bdf6",
  "9429dde468dec3ef83be056023829e1f81890c18",
  "2f9d65fc1c7367edd8e37809c7af0bc73ac04565",
  "880cbf208100a85e533e8db5bae5a3a2ad613ca0",
  "255f35baaa00581047c56ba2a0dbce1589040140",
  "5cd114d30c4263d6345d7613ebb779590e640e76",
  "2096f21199e47bcbd3baee2de40d12f8aa583a62",
  "37418739a320537d26bb9908dba372691d22f2a2",
  "5a0e181bc5d5cb6e36e090e479512ce68b55a0bb",
  "bc1755613b87b7741b6bc44e2b0769bee434b027",
  "0c9387536695cf4740925badc321280ea0b3026d",
  "94cf9e01edc041ca4cbf3819f604d4cb989174f3",
  "38628828a322093ac082794a1c0d980bdfd6c36b",
  "b75c2bf708da5f19bdbe388a3ff5298af225ba7b",
  "af3d3e354d313fd56e82a2ab71f480d5619e7b9e",
  "89bb06cf051d89fcaada814f427d7c9deb51542a",
  "f1d4d753e671a17a28c81b2479ec98e81d5d716a",
  "f2a3ee3a063ed5f13e2134a6a38437e1a4d997fc",
  "4b73168fbfbb2f13f11e56e368244166955f6af2",
  "115f7da3034a79662887fc4a45d3c3b1224bb43a",
  "a370a9b15d9c3fa916e7312df6682d0a27cc2293",
  "f944146955ca886370f3de464865f311998cb25b",
  "8a4a5002d878e6f849068106a92339f0f6be02dc",
  "2e364df5f45b29e8f5cf6e747a0c2e9781352e0d",
  "4508d66ff4cd3fde31959cc8b998810f367be321",
  "src/hub-liveness.js",
  "174 extra Discord channels",
  "reversible new-snapshot reconciliation",
  "destructive cleanup",
  "owner-authorized reversible duplicate cleanup",
  "cleanup-backup.json",
  "cleanup-rollback",
  "cleanup:red-check",
  "BridgeEchoStore",
  "VoiceReflection",
  "text:marker",
  "voice:red-check",
  "Portal intent approval and relay-set confirmation are not held",
  "text reflection works with privileged intents off",
  "one bot identity reflects a mix",
  "voicePoolState=ready",
  "active acceptance claim is stopped",
  "voice proof is held until real frames flow in both directions",
  "DISCORD_PRIVILEGED_INTENTS=false",
  "wss://relay.damus.io,wss://relay.primal.net,wss://nos.lol,wss://relay.snort.social",
  "988af764450d7128e20e8d31004efb717fd10abfd79e57224465863d81468711",
  "BRIDGE_PRIVATE_KEY_HEX",
  "zellous-discover",
  "I reported, verbatim"
];

function assertAlignment(text) {
  for (const needle of needles) assert.ok(text.indexOf(needle) >= 0, "missing spec alignment " + needle);
  assert.ok(texts.get("docs/SPEC_ALIGNMENT.md").indexOf("it is historical only") >= 0, "earlier pin must be historical");
}

function selfTest() {
  let threw = false;
  try { assertAlignment(all.split("174 extra Discord channels").join("unknown extra channels")); } catch { threw = true; }
  assert.ok(threw, "stale duplicate-channel fact did not fail");
  threw = false;
  try { assertAlignment(all.split("988af764450d7128e20e8d31004efb717fd10abfd79e57224465863d81468711").join("wrong-owner")); } catch { threw = true; }
  assert.ok(threw, "wrong owner identity did not fail");
  threw = false;
  try { assertAlignment(all.split("owner-authorized reversible duplicate cleanup").join("unknown cleanup")); } catch { threw = true; }
  assert.ok(threw, "owner cleanup fact did not fail");
  threw = false;
  try { assertAlignment(all.split("VoiceReflection").join("UnknownReflection")); } catch { threw = true; }
  assert.ok(threw, "voice reflection fact did not fail");
  threw = false;
  try { assertAlignment(all.split("Portal intent approval and relay-set confirmation are not held").join("Portal approval is held")); } catch { threw = true; }
  assert.ok(threw, "held direction did not fail");
  threw = false;
  try { assertAlignment(all.split("voicePoolState=ready").join("voicePoolState=insufficient")); } catch { threw = true; }
  assert.ok(threw, "one-identity ready pool did not fail");
  threw = false;
  try { assertAlignment(all.split("one bot identity reflects a mix").join("two identities are required")); } catch { threw = true; }
  assert.ok(threw, "one mixing identity fact did not fail");
  threw = false;
  try { assertAlignment(all.split("active acceptance claim is stopped").join("acceptance claim active")); } catch { threw = true; }
  assert.ok(threw, "held acceptance state did not fail");
  threw = false;
  try { assertAlignment(all.split("I reported, verbatim").join("third-person report")); } catch { threw = true; }
  assert.ok(threw, "first-person requirement did not fail");
  threw = false;
  try { assertAlignment(all.split("f2a3ee3a063ed5f13e2134a6a38437e1a4d997fc").join("wrong-live-pin")); } catch { threw = true; }
  assert.ok(threw, "current live pin did not fail");
  console.log("SPEC_ALIGNMENT_SELF_TEST_PASS");
}

if (process.argv.includes("--self-test")) selfTest();
else {
  assertAlignment(all);
  console.log("SPEC_ALIGNMENT_PASS docs=" + String(docs.length) + " currentPin=b4540827433394a7e7649ad30f57150b8f8fe2d0");
}
