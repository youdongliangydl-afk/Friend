import { test } from 'node:test';
import assert from 'node:assert/strict';
import { report } from './report.mjs';

test('CSV preserves input order and uses line totals',()=>{
  const rows=[{id:'X1',product:'Desk',count:2,price:100},{id:'X2',product:'Chair',count:3,price:20}];
  assert.equal(report(rows,'csv'),'id,product,count,price,total\nX1,Desk,2,100,200\nX2,Chair,3,20,60\n');
});
test('Unsupported formats are rejected',()=>{
  assert.throws(()=>report([],'unknown'),/Unsupported/);
});
