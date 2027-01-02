import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ROLL_FIELDS, hasRollNotes, readRollField, freeSizeNote, replaceFreeSizeNote, updateRollField, invalidRollField, validRollValue } from '../src/lib/process/roll-spec-notes'

const field = (key: string) => ROLL_FIELDS.find(f => f.key === key)!
test('roll template preserves free text, other fields, and supports clearing one field', () => {
  let note = '既存メモ\n図面は別途確認'
  note = updateRollField(note, field('width'), '300')
  note = updateRollField(note, field('core'), '76.2')
  note = updateRollField(note, field('width'), '320')
  assert.equal(readRollField(note, field('width')), '320')
  assert.equal(readRollField(note, field('core')), '76.2')
  assert.equal(freeSizeNote(note), '既存メモ\n図面は別途確認')
  assert.equal(hasRollNotes(note), true)
  note = replaceFreeSizeNote(note, '更新したメモ')
  assert.equal(readRollField(note, field('width')), '320')
  note = updateRollField(note, field('width'), '')
  assert.equal(readRollField(note, field('width')), '')
  assert.equal(readRollField(note, field('core')), '76.2')
  assert.equal(freeSizeNote(note), '更新したメモ')
})
test('numeric fields, zero splices and unverified choices are validated without defaults', () => {
  assert.equal(validRollValue(field('width'), ''), true)
  for (const value of ['-1','0','Infinity','1e3','abc']) assert.equal(validRollValue(field('width'), value), false)
  assert.equal(validRollValue(field('core'), '76.2'), true)
  assert.equal(validRollValue(field('splice'), '0'), true)
  assert.equal(validRollValue(field('splice'), '1.5'), false)
  assert.equal(validRollValue(field('side'), '未登録値'), false)
  assert.equal(validRollValue(field('side'), '要確認'), true)
  const note = updateRollField('', field('width'), '0')
  assert.equal(invalidRollField(note)?.key, 'width')
  assert.equal(invalidRollField(updateRollField(note, field('width'), '300')), undefined)
})
