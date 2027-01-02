// not Bend: Vitest exercises the public spreadsheet API, including spill cells.
import { describe, expect, it } from 'vite-plus/test';
import { createSpreadsheet } from '../src/index.js';

function evaluate(formula: string, source = 'set A1 value n 2\nset A2 value n 3') {
  const sheet = createSpreadsheet();
  sheet.executeCommand(`${source}\nset E1 formula ${formula}`);
  return sheet;
}

describe('joined text in scalar, range and array operators', () => {
  it.each(['A1', 'A1:A2', 'VSTACK(A1:A2)'])('%s uses the scalar text subtype', (left) => {
    const sheet = evaluate(`${left}&"!"`, 'set A1 text tw hello\nset A2 text tw world');
    expect(sheet.exportCell('E1')).toMatchObject({ datavalue: 'hello!', valuetype: 'tpw' });
    if (left !== 'A1') {
      expect(sheet.exportCell('E2')).toMatchObject({ datavalue: 'world!', valuetype: 'tpw' });
    }
  });

  it('keeps the plain subtype when the array is on the right and joins again', () => {
    const sheet = evaluate('"["&VSTACK(A1:A2)&"]"', 'set A1 text tw hello\nset A2 text tw world');
    expect(sheet.exportCell('E2')).toMatchObject({ datavalue: '[world]', valuetype: 'tpw' });
  });

  it('preserves plain text and propagates array cell errors', () => {
    const sheet = evaluate('VSTACK(A1:A2)&"!"', 'set A1 text t ok\nset A2 formula 1/0');
    expect(sheet.exportCell('E1')).toMatchObject({ datavalue: 'ok!', valuetype: 't' });
    expect(sheet.exportCell('E2')).toMatchObject({ valuetype: 'e#DIV/0!' });
  });
});

describe.each(['CONCAT', 'CONCATENATE'])('%s', (name) => {
  it.each([
    ['SEQUENCE(2)', '12'],
    ['A1:A2+1', '34'],
    ['"x",SEQUENCE(2,2),"y",SEQUENCE(1,2,5)', 'x1234y56'],
    ['A1:A3', '23'],
    ['"a",1/0,12,"b"', 'a12b'],
  ])('joins %s in argument and row-major order', (args, expected) => {
    expect(evaluate(`${name}(${args})`).exportCell('E1')).toMatchObject({
      datavalue: expected, valuetype: 't',
    });
  });

  it('ignores error cells inside an array without dropping its neighbors', () => {
    const source = 'set A1 text t a\nset A2 formula 1/0\nset A3 text t b';
    expect(evaluate(`${name}(VSTACK(A1:A3))`, source).exportCell('E1')).toMatchObject({
      datavalue: 'ab', valuetype: 't',
    });
  });

  it('rejects a LAMBDA instead of converting its closure to text', () => {
    expect(evaluate(`${name}("prefix",LAMBDA(x,x))`).exportCell('E1')).toMatchObject({
      valuetype: 'e#VALUE!',
    });
  });
});

describe('literal replacement', () => {
  it.each([999, 1000])('keeps all %i original characters on a miss', (size) => {
    const raw = `REGEXREPLACE(REPT("a",${size}),"z",REPT("b",${size}))`;
    expect(evaluate(raw).exportCell('E1')).toMatchObject({
      datavalue: 'a'.repeat(size), valuetype: 't',
    });
    expect(evaluate(`LEN(${raw})`).exportCell('E1')).toMatchObject({ datavalue: size, valuetype: 'n' });
  });

  it.each([
    'REGEXREPLACE(REPT("a",1000),"a",REPT("b",1000))',
    'REGEXREPLACE("abc","z+","x")',
    String.raw`REGEXREPLACE("abc","z","\1")`,
  ])('keeps the original refusal for %s', (formula) => {
    expect(evaluate(formula).exportCell('E1')).toMatchObject({ valuetype: 'e#VALUE!' });
  });
});

describe('range arguments and adjacent scalar callers', () => {
  it.each([
    ['LET(q,A1:A2,SUM(q))', 5],
    ['LAMBDA(x,SUM(x))(A1:A2)', 5],
    ['LET(q,A1:A2,LAMBDA(x,SUM(x))(q))', 5],
    ['SUM(A1:A2*2)', 10],
    ['LET(q,A1:A2,SUM(q)+SUM(q))', 10],
    ['LAMBDA(x,SUM(x))($A$1:$A$2)', 5],
    ['IFERROR(CONCAT(LAMBDA(x,x)),7)', 7],
    ['TEXTJOIN(",",1,SEQUENCE(2))', '1,2'],
  ])('%s', (formula, expected) => {
    expect(evaluate(formula).exportCell('E1')).toMatchObject({ datavalue: expected });
  });

  it('keeps the worksheet name and direct spill paths distinct', () => {
    const sheet = evaluate('SUM(area)', 'set A1 value n 2\nset A2 value n 3\nname define area =A1:A2');
    expect(sheet.exportCell('E1')).toMatchObject({ datavalue: 5, valuetype: 'n' });
    const spill = evaluate('A1:A2');
    expect(spill.exportCell('E1')).toMatchObject({ datavalue: 2, valuetype: 'n' });
    expect(spill.exportCell('E2')).toMatchObject({ datavalue: 3, valuetype: 'n' });
  });

  it.each(['LET(q,A1:A2,q)', 'LAMBDA(x,x)(A1:A2)'])('spills the range returned by %s', (formula) => {
    const sheet = evaluate(formula);
    expect(sheet.exportCell('E1')).toMatchObject({ datavalue: 2, valuetype: 'n' });
    expect(sheet.exportCell('E2')).toMatchObject({ datavalue: 3, valuetype: 'n' });
  });

  it('does not conflate arithmetic overflow with exhausted LAMBDA work', () => {
    expect(evaluate('10^400').exportCell('E1')).toMatchObject({
      valuetype: 'e#NUM!', errors: 'Numeric overflow',
    });
  });
});
