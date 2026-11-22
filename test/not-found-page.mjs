import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const HTML = readFileSync(new URL('../404.html', import.meta.url), 'utf8');

function resolveBase(pathname) {
  const inline = HTML.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/i);
  assert.ok(inline, '404.html の head 内に base 解決スクリプトが必要');
  const inserted = [];
  const context = vm.createContext({
    location: { pathname },
    document: {
      createElement: tag => ({ tagName: tag.toUpperCase(), href: '' }),
      head: { appendChild: node => inserted.push(node) }
    }
  });
  vm.runInContext(inline[1], context);
  assert.equal(inserted.length, 1, 'base 要素を1つだけ挿入する');
  assert.equal(inserted[0].tagName, 'BASE');
  return inserted[0].href;
}

test('404.html の base 解決スクリプトは最初の外部参照より前に配置し、noindex を保つ', () => {
  const scriptPos = HTML.indexOf('<script>');
  const firstLinkPos = HTML.indexOf('<link ');
  assert.ok(scriptPos > 0 && firstLinkPos > 0, 'script と link が存在する');
  assert.ok(scriptPos < firstLinkPos, 'base 挿入は最初の link（favicon / stylesheet）より前に実行する');
  assert.match(HTML, /<meta name="robots" content="[^"]*noindex/);
});

test('深い不存在URLでも、GitHub Pages と独自ドメインの両方で相対参照がサイトルートへ解決される', () => {
  const cases = [
    ['/salon-booking-site/missing', '/salon-booking-site/'],
    ['/salon-booking-site/deep/nested/page', '/salon-booking-site/'],
    ['/salon-booking-site/404.html', '/salon-booking-site/'],
    ['/salon-booking-site', '/salon-booking-site/'],
    ['/missing', '/'],
    ['/deep/nested/page', '/'],
    ['/404.html', '/'],
    ['/salon-booking-site-v2/deep/page', '/']
  ];
  const refs = [...HTML.matchAll(/<(?:link|script|a)\b[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)]
    .map(match => match[1]);
  assert.ok(refs.length >= 6, 'CSS・JS・favicon・遷移先リンクが含まれる');

  for (const [pathname, expectedBase] of cases) {
    const baseHref = resolveBase(pathname);
    assert.equal(baseHref, expectedBase, `${pathname} の base.href`);
    for (const ref of refs) {
      const resolved = new URL(ref, `https://example.invalid${baseHref}`);
      assert.ok(resolved.pathname.startsWith(expectedBase), `${pathname} から ${ref} の解決先`);
      assert.equal(resolved.pathname.includes('/deep/'), false, `${pathname} の深い階層が ${ref} に残らない`);
    }
  }
});
