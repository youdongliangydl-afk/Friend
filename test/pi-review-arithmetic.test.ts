import test from 'node:test';
import assert from 'node:assert/strict';
import { checkedSums } from '../src/pi/review-arithmetic';

test('Personal has exact decimal sums of bounded groups, without evaluation or a shell',()=>{
  assert.deepEqual(checkedSums([[40,19,31,30],[42,45,25],[240,-120,-112],[0.1,0.2],[1,-1]])?.map(s=>s.total),
    ['120','112','8','0.3','0']);
  assert.deepEqual(checkedSums([[0.000001,-0.000002],[999999999999,0.12]])?.map(s=>s.total),
    ['-0.000001','999999999999.12']);
  assert.equal(checkedSums(undefined),undefined);
  for(const x of ['42+45+25',{},[],[[]],[[1,'2']],[[Infinity]],[[NaN]],[[1e14]],[[1e-9]],[Array(65).fill(5)],Array(13).fill([1])])
    assert.throws(()=>checkedSums(x));
});
