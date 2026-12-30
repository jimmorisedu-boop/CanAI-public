import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrandMark } from './BrandMark'

test('BrandMark renders the unified viewfinder mark with theme accent', () => {
  const html = renderToStaticMarkup(<BrandMark size={20} />)
  assert.match(html, /viewBox="0 0 64 64"/)
  assert.match(html, /aria-hidden="true"/)
  assert.match(html, /M22 10 H50/)
  assert.match(html, /var\(--accent, #d33f21\)/)
})

test('client and landing favicons share the unified viewfinder SVG', () => {
  const clientFavicon = readFileSync(new URL('../../public/favicon.svg', import.meta.url), 'utf8')
  assert.match(clientFavicon, /M22 10 H50/)
  assert.match(clientFavicon, /#14181c/)
  assert.match(clientFavicon, /#d33f21/)

  const landingFaviconUrl = new URL('../../../landing-page/dist/assets/favicon.svg', import.meta.url)
  if (existsSync(landingFaviconUrl)) {
    const landingFavicon = readFileSync(landingFaviconUrl, 'utf8')
    assert.equal(landingFavicon, clientFavicon)
  }
})
