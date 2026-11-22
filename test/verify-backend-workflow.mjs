import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const readWorkflow = name => readFileSync(resolve(ROOT, '.github/workflows', name), 'utf8');

function extractEventPaths(yaml, eventName) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === `${eventName}:`);
  assert.ok(start >= 0, `${eventName} セクションが必要`);
  const paths = [];
  let inPaths = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    if (/^  [a-z_]+:/.test(line)) break;
    if (/^\s+paths:\s*$/.test(line)) { inPaths = true; continue; }
    if (inPaths) {
      const item = line.match(/^\s+-\s+['"]?([^'"]+)['"]?\s*$/);
      if (item) paths.push(item[1]);
      else if (/^\s+\S/.test(line)) break;
    }
  }
  return paths;
}

function extractRunScripts(yaml) {
  const scripts = [];
  for (const line of yaml.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s*run:\s*(.+)$/);
    if (!match) continue;
    for (const token of match[1].split(/\s+/)) {
      const cleaned = token.replace(/^['"]|['"]$/g, '');
      if (/^(?:test|tools)\//.test(cleaned)) scripts.push(cleaned);
    }
  }
  return scripts;
}

test('verify-backend.yml の push と pull_request の paths が完全一致し重複がない', () => {
  const yaml = readWorkflow('verify-backend.yml');
  const pushPaths = extractEventPaths(yaml, 'push');
  const prPaths = extractEventPaths(yaml, 'pull_request');
  assert.ok(pushPaths.length > 0, 'push.paths が空ではない');
  assert.equal(new Set(pushPaths).size, pushPaths.length, 'push.paths に重複がない');
  assert.equal(new Set(prPaths).size, prPaths.length, 'pull_request.paths に重複がない');
  assert.deepEqual(pushPaths, prPaths, 'push.paths と pull_request.paths が一致している');
});

test('主要workflowの run 行に並ぶ test/tools スクリプトがすべて実在する（空白抜け等を防止）', () => {
  for (const workflow of ['verify-backend.yml', 'publish-site.yml']) {
    const scripts = extractRunScripts(readWorkflow(workflow));
    assert.ok(scripts.length > 0, `${workflow} に実行スクリプトがある`);
    for (const script of scripts) {
      assert.equal(existsSync(resolve(ROOT, script)), true, `${workflow}: ${script} が実在する`);
    }
  }
});

test('verify-backend.yml が直接実行する test ファイルは paths の監視対象に含まれる', () => {
  const yaml = readWorkflow('verify-backend.yml');
  const pushPaths = extractEventPaths(yaml, 'push');
  const matchPath = target => pushPaths.some(pattern => {
    if (!pattern.includes('*')) return pattern === target;
    const regex = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
    return regex.test(target);
  });
  for (const script of extractRunScripts(yaml)) {
    if (!script.startsWith('test/')) continue;
    assert.equal(matchPath(script), true, `verify-backend.yml の paths に ${script} を含める`);
  }
});
