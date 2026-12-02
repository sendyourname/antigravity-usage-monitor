import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'src', 'styles.css'), 'utf8');

const result = await esbuild.build({
  entryPoints: [path.join(PLUGIN_ROOT, 'ui', 'src', 'main.ts')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022'],
  write: false,
  platform: 'browser',
});

const js = result.outputFiles[0].text;

// Escape closing script tags safely if any exist inside bundled strings
const safeJs = js.replace(/<\/script/gi, '<\\/script');

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Usage &amp; Diff Monitor</title>
  <style>${css}</style>
</head>
<body>
  <div id="root"></div>
  <script type="module">${safeJs}</script>
</body>
</html>
`;

const outDir = path.join(PLUGIN_ROOT, 'ui', 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'app.html');
fs.writeFileSync(outPath, html, 'utf8');

const sizeKb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`Built self-contained MCP App UI -> ${outPath} (${sizeKb} KB)`);
