import assert from 'node:assert/strict'
import test from 'node:test'
import { safeExternalHttpUrl, safeHref } from './safeUrl.js'

test('safeExternalHttpUrl accepts only http/https URLs and rejects scriptable/relative schemes', () => {
  assert.equal(safeExternalHttpUrl('https://example.com/a?x=1'), 'https://example.com/a?x=1')
  assert.equal(safeExternalHttpUrl('http://localhost:8787/admin'), 'http://localhost:8787/admin')
  assert.equal(safeExternalHttpUrl('  https://fal.ai/models/x  '), 'https://fal.ai/models/x')

  for (const bad of [
    undefined,
    null,
    '',
    '   ',
    '//evil.example/phish',
    '/relative/path',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:user@example.com',
    'https://evil.com/\nnewline',
  ]) {
    assert.equal(safeExternalHttpUrl(bad), null, `expected rejected: ${String(bad)}`)
  }
})

test('safeHref permits local relative routes and safe external links while blocking protocol-relative and dangerous schemes', () => {
  assert.equal(safeHref('/media/file.png'), '/media/file.png')
  assert.equal(safeHref('./asset.png'), './asset.png')
  assert.equal(safeHref('../parent.png'), '../parent.png')
  assert.equal(safeHref('#section'), '#section')
  assert.equal(safeHref('https://example.com/path'), 'https://example.com/path')
  assert.equal(safeHref('mailto:team@example.com'), null)
  assert.equal(safeHref('mailto:team@example.com', { allowMailto: true }), 'mailto:team@example.com')

  for (const bad of [
    '//evil.com/payload',
    '///evil.com',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'blob:https://example.com/123',
    'custom-scheme:foo',
  ]) {
    assert.equal(safeHref(bad), null, `expected rejected: ${bad}`)
  }
})
