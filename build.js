// @ts-check
import beautifier from 'js-beautify';
const { js: beautify } = beautifier;
import UglifyJS from 'uglify-js';
import fs from 'fs';
import webpack from 'webpack';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import ModUtils, { minifyCode } from './modUtils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

// ───────────────────────────────────────────────────────────────────────────────
// PREPARE BUILD FOLDER + STATIC ASSETS
// ───────────────────────────────────────────────────────────────────────────────
if (!fs.existsSync("./build")) fs.mkdirSync("./build");
fs.cpSync("./static/", "./build/", { recursive: true });
fs.cpSync("./assets/", "./build/assets/", { recursive: true });

const buildTimestamp = Date.now().toString();
fs.writeFileSync(
  "./build/index.html",
  fs.readFileSync("./build/index.html").toString().replace(/buildTimestamp/g, buildTimestamp)
);
fs.writeFileSync(
  "./build/sw2.js",
  fs.readFileSync("./build/sw2.js").toString().replace("buildTimestamp", buildTimestamp)
);

// ───────────────────────────────────────────────────────────────────────────────
// WEBPACK BUNDLE FOR FX CLIENT RUNTIME
// ───────────────────────────────────────────────────────────────────────────────
const buildClientCode = () =>
  /** @type {Promise<void>} */
  (new Promise((resolve, reject) => {
    console.log("Building client code...");
    webpack({
      mode: 'production',
      entry: { fxClient: "./src/main.js" },
      output: {
        path: path.resolve(__dirname, 'build'),
        filename: 'fx.bundle.js',
      },
    }, (err, stats) => {
      if (err) {
        if (err.details) console.error(err.details);
        return reject(err);
      }
      const info = stats?.toJson();
      if (stats?.hasWarnings()) console.warn(info?.warnings);
      if (stats?.hasErrors()) {
        console.error(info?.errors);
        return reject("Webpack compilation error");
      }
      fs.writeFileSync(
        "./build/fx.bundle.js",
        Buffer.concat([
          fs.readFileSync("./game/build_artefacts.js"),
          fs.readFileSync("./build/fx.bundle.js")
        ])
      );
      resolve();
    });
  }));

// ───────────────────────────────────────────────────────────────────────────────
// PATCH MINIFIED GAME CODE
// ───────────────────────────────────────────────────────────────────────────────
async function patchGameCode() {
  console.log("Building FX Client");
  // The downloader (index.js) should have created game/latest.js already
  let script = fs.readFileSync('./game/latest.js', 'utf8').trim();

  // 1) Run opcode finder (creates build/opcodes.json). Non-fatal if it fails.
  try {
    execSync("node tools/opcodefinder.js game/latest.js build/opcodes.json", { stdio: "inherit" });
  } catch (e) {
    console.warn("opcodeFinder failed (non-fatal):", e?.message || e);
  }

  // 2) Expose top-level for easier dictionary matching (strip IIFE if present)
  const exposeVarsToGlobalScope = true;
  if (exposeVarsToGlobalScope && script.startsWith("\"use strict\";    (function () {") && script.endsWith("})();"))
    script = script.slice("\"use strict\";    (function () {".length, -"})();".length);
  if (exposeVarsToGlobalScope && script.startsWith("(function () {") && script.endsWith("})();"))
    script = script.slice("(function () {".length, -"})();".length);

  // 3) Expand string-table S[...] → "literal"
  const stringArrayRaw = script.match(/var S=(\[.+?"\]);/)?.[1];
  if (stringArrayRaw === undefined) throw new Error("cannot find the string array");
  const stringArray = JSON.parse(stringArrayRaw);
  script = script.replace(/\bS\[(\d+)\]/g, (_m, idx) => `"${stringArray[idx]}"`);

  // 4) Construct ModUtils with minified code
  const modUtils = new ModUtils(minifyCode(script));

  // Seed the dictionary by matching some known code (unchanged from upstream)
  /** @type {{ code: string, addToDictionary: string[] }[]} */
  const codeSegments = [{
    code: `player = aQ.eF(eR);
      if (game.gIsReplay) { game.playerId = player; }
      str = __L(/* Player: {0} */ [b0.context.truncateAndFillText(playerData.rawPlayerNames[player], b0.qZ.sN(0, 10), 150)]) + "   ";
      str += __L(/* Strength: {10} */ [b0.rY.formatNumber(playerData.playerBalances[player])]) + "   ";
      str += __L(/* Territory: {10} */ [b0.rY.formatNumber(playerData.playerTerritories[player])]) + "   ";
    `,
    addToDictionary: ["game", "gIsReplay", "playerData", "rawPlayerNames", "playerBalances", "playerTerritories"]
  }];
  codeSegments.forEach(({ code, addToDictionary }) => modUtils.matchCode(code, { addToDictionary }));

  // 5) Apply our patch modules
  const { default: applyPatches } = await import('./patches/main.js');
  console.log("Applying patches...");
  applyPatches(modUtils);

  // 6) Pass through Uglify (stable with our replaceCode output)
  const minRes = UglifyJS.minify(modUtils.script, { compress: { arrows: false }, mangle: false });
  if (minRes.error) {
    console.log("error while passing through UglifyJS, replaceCode replacements might have caused errors");
    throw minRes.error;
  }
  if (minRes.warnings) console.log(minRes.warnings);
  modUtils.script = minRes.code;

  const { matchDictionaryExpression, generateRegularExpression } = modUtils;
  const dictionary = modUtils.dictionary;

  [
    /,this\.(?<gIsTeamGame>\w+)=this\.\w+<7\|\|9===this\.\w+,/g,
    /=function\((\w+),(\w+),\w+\){\1===(?<game>\w+)\.(?<playerId>\w+)\?\w+\(175," "\+\w+\(\d+,\[(?<playerData>\w+)\.(?<playerNames>\w+)\[\2\]\]\)\+": ",1001,\2,\w+\(/g,
    /function \w+\(\)\{if\(2===(?<game>\w+)\.(?<gameState>\w+)\)return 1;\w+\.\w+\(\),\1\.\2=2,\1\.\w+=\1.\w+\}/g,
    /(function \w+\((\w+),(?<fontSize>\w+),(?<x>\w+),(?<y>\w+),(?<canvas>\w+)\){)(\6\.fillText\((?<playerData>\w+)\.(?<playerNames>\w+)\[\2\],\4,\5\)),(\2<(?<game>\w+)\.(?<gHumans>\w+)&&2!==\8\.(?<playerStates>\w+)\[[^}]+)}/g,
    /\w+\.font=(?<fontGeneratorFunction>\w+\.\w+\.\w+)\(1,\.39\*this\.\w+\),/g
  ].forEach(matchDictionaryExpression);

  [
    "1===a.b?this.@gLobbyMaxJoin=this.@gHumans:this.gLobbyMaxJoin=this.@data.@playerCount,this.tZ=this.gLobbyMaxJoin,this.@gBots=this.gLobbyMaxJoin-this.gHumans,this.sg=0,",
    "[0]=__L(),@strs[1]=@game.@gIsSingleplayer?__L():__L(),",
    "?(this.gB=Math.floor(.066*aK.fw),g5=aK.g5-4*@uiSizes.@gap-this.gB):",
    `for(a0L=new Array(@game.@gMaxPlayers),a0A.font=a07,@i=game.gMaxPlayers-1;0<=i;i--)a0L[i]=i+1+".",@playerData.@playerNames[i]=aY.qW.tm(playerData.@rawPlayerNames[i],a07,a0W),a0K[i]=Math.floor(a0A.measureText(playerData.playerNames[i]).width);`,
    `var dt=@MenuManager.@getState();if(6===dt){if(4211===d)`
  ].forEach(code => {
    const { expression } = generateRegularExpression(code, true);
    matchDictionaryExpression(expression);
  });

  modUtils.executePostMinifyHandlers();
  script = modUtils.script;

  // 7) Emit dictionary for the runtime bundle prefix
  fs.writeFileSync(
    "./game/build_artefacts.js",
    `const buildTimestamp="${buildTimestamp}"; const dictionary=${JSON.stringify(dictionary)};\n`
  );

  console.log("Formatting code...");
  script = beautify(script, {
    indent_size: 1,
    indent_char: "\t",
    max_preserve_newlines: 5,
    preserve_newlines: true,
    indent_scripts: "normal",
    brace_style: "collapse",
    space_before_conditional: true,
    wrap_line_length: 250
  });

  fs.writeFileSync("./build/game.js", script);
  console.log("Wrote ./build/game.js");
}

// Run
if (!process.argv.includes("--skip-patching")) await patchGameCode();
if (!process.argv.includes("--patch-only"))   await buildClientCode();

console.log("Build done");
