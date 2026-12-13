import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildBoardItemLink,
  normalizeServerOrigin,
  parseBoardItemLink,
  readRequestedItemId,
  readTabletRequestedBoard,
} from './itemLink'

test('buildBoardItemLink produces a universal /go/board URL from server origin', () => {
  assert.equal(
    buildBoardItemLink('https://89.106.89.127/v3/extra?x=1', 'prj_123', 'itm_abc-9'),
    'https://89.106.89.127/go/board/prj_123?item=itm_abc-9',
  )
  assert.equal(buildBoardItemLink('', 'prj_123', 'itm_1'), null)
  assert.equal(buildBoardItemLink('https://89.106.89.127', '../bad', 'itm_1'), null)
  assert.equal(buildBoardItemLink('https://89.106.89.127', 'prj_123', 'bad id'), null)
})

test('parseBoardItemLink recognizes team /go/board links only for matching origin', () => {
  const link = 'https://89.106.89.127/go/board/prj_team1?item=item_42'
  assert.deepEqual(parseBoardItemLink(link, 'https://89.106.89.127'), {
    projectId: 'prj_team1',
    itemId: 'item_42',
  })
  assert.deepEqual(parseBoardItemLink(`  ${link}  `, 'https://89.106.89.127/'), {
    projectId: 'prj_team1',
    itemId: 'item_42',
  })
  assert.equal(parseBoardItemLink(link, 'https://other.example.com'), null)
  assert.equal(parseBoardItemLink(link, null), null)
  assert.deepEqual(parseBoardItemLink('https://89.106.89.127/go/board/prj_team1', 'https://89.106.89.127'), {
    projectId: 'prj_team1',
  })
  assert.equal(parseBoardItemLink('https://89.106.89.127/go/board/prj_team1?item=bad/id', 'https://89.106.89.127'), null)
})

test('parseBoardItemLink recognizes tablet and local desktop deep links', () => {
  assert.deepEqual(
    parseBoardItemLink('https://89.106.89.127/tablet/?project=prj_1&item=obj_9', 'https://89.106.89.127'),
    { projectId: 'prj_1', itemId: 'obj_9' },
  )
  assert.deepEqual(
    parseBoardItemLink('http://127.0.0.1:8788/?project=cloud%3Aprj_1&item=obj_9', 'https://89.106.89.127'),
    { projectId: 'prj_1', itemId: 'obj_9' },
  )
  // Local board URLs are ignored for network-board jump
  assert.equal(
    parseBoardItemLink('http://127.0.0.1:8788/?project=local%3Aprj_1&item=obj_9', 'https://89.106.89.127'),
    null,
  )
  // Multi-word text containing a URL is not treated as a pasted deep link
  assert.equal(
    parseBoardItemLink('check https://89.106.89.127/go/board/prj_1?item=obj_9', 'https://89.106.89.127'),
    null,
  )
})

test('readRequestedItemId and readTabletRequestedBoard validate identifiers', () => {
  assert.equal(readRequestedItemId('http://127.0.0.1:8788/?project=cloud:p1&item=i_99'), 'i_99')
  assert.equal(readRequestedItemId('http://127.0.0.1:8788/?project=cloud:p1&item=bad%20id'), null)
  assert.deepEqual(readTabletRequestedBoard('https://89.106.89.127/tablet/?project=p1&item=i_99'), {
    projectId: 'p1',
    itemId: 'i_99',
  })
  assert.deepEqual(readTabletRequestedBoard('https://89.106.89.127/tablet/?project=cloud:p1'), {
    projectId: 'p1',
  })
  assert.equal(readTabletRequestedBoard('https://89.106.89.127/tablet/?project=p1&item=../x'), null)
  assert.equal(normalizeServerOrigin('javascript:alert(1)'), null)
})
