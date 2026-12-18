import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { readAsarHeader, flatten, readEntry } from '../tools/asar.mjs'

test('ASAR: payload starts after the aligned header, including UTF-8 file names', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mesh-asar-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const file = path.join(dir,'demo.asar')
  const seen = new Set()
  for (let n = 0; n < 4; n++) {
    const name = '示例'+'x'.repeat(n)
    const json = Buffer.from(JSON.stringify({files:{[name]:{size:4,offset:'1'}}}))
    const pad = (4 - json.length % 4) % 4
    seen.add(pad)
    const prefix = Buffer.alloc(16)
    const size = json.length + pad
    ;[4, size+8, size+4, json.length].forEach((v,i) => prefix.writeUInt32LE(v,i*4))
    const blob = Buffer.concat([prefix,json,Buffer.alloc(pad),Buffer.from('_data')])
    fs.writeFileSync(file, blob)
    const { header, contentBase } = readAsarHeader(file)
    const [entry] = flatten(header)
    assert.equal(entry.path,name)
    assert.equal(readEntry(file,entry,contentBase).toString(),'data')
    fs.writeFileSync(file,blob.subarray(0,contentBase-1))
    assert.throws(() => readAsarHeader(file),/头部不完整/)
  }
  assert.equal(seen.size,4)
})
