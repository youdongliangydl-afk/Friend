/** Pure, bounded arithmetic for Personal. No expressions are executed.
 * Use the decimal digits supplied, including signed adjustments. */
const atom = /^(-?)(\d{1,12})(?:\.(\d{1,6}))?$/u;
const scale = 1_000_000n;
function decimal(value:string) {
  const parts=atom.exec(value);
  if (!parts) return;
  return (parts[1]? -1n:1n)*(BigInt(parts[2])*scale + BigInt((parts[3]??'').padEnd(6,'0')));
}
function render(v:bigint) {
  const x=v<0n?-v:v;
  const lower=String(x%scale).padStart(6,'0').replace(/0+$/u,'');
  return (v<0n?'-':'')+String(x/scale)+(lower?'.'+lower:'');
}

export function checkedSums(input:unknown) {
  if (input===undefined) return;
  if (!Array.isArray(input) || !input.length || input.length>12) throw Error('sums 需要 1 到 12 组数字。');
  return input.map(values=>{
    if (!Array.isArray(values) || !values.length || values.length>64) throw Error('每组需要 1 到 64 个数字。');
    let total=0n;
    for (const value of values) {
      const number=typeof value==='number' && Number.isFinite(value) ? decimal(String(value)) : undefined;
      if (number===undefined) throw Error('只接受最多 12 位整数和 6 位小数的数字。');
      total+=number;
    }
    return {values,total:render(total)};
  });
}
