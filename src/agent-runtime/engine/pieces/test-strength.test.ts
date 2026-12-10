import { describe, expect, it } from 'vitest'
import { ecosystemOf, lineSimilarity, strengthCounts, stripCode, taggedTestStrength, weakening } from './test-strength.js'

const strength = (source: string, line: number, form: 'title' | 'comment', file: string) => taggedTestStrength(source, line, form, ecosystemOf(file))

describe('stripCode', () => {
  it('blanks comments and string contents and keeps every offset', () => {
    const source = "const a = 'x(1)' // call(2)\n/* expect( */ b(`t ${c('}')} u`)\nconst r = /[/'\"]\\//.test(d)\n"
    const code = stripCode(source, 'js')!
    expect(code).toHaveLength(source.length)
    expect(code.split('\n')).toHaveLength(source.split('\n').length)
    expect(code).not.toContain('call')
    expect(code).not.toContain('expect')
    expect(code).toContain('c(')
    expect(code).toContain('.test(d)')
  })
  it('refuses source whose literal or comment never closes', () => {
    expect(stripCode("it('open", 'js')).toBeUndefined()
    expect(stripCode('/* never closed', 'go')).toBeUndefined()
    expect(stripCode('x = `open ${a', 'js')).toBeUndefined()
    expect(stripCode('s = """never closed', 'python')).toBeUndefined()
  })
  it('follows each language: Python triple quotes, Rust raw strings and lifetimes, Go raw strings and runes', () => {
    expect(stripCode('x = """assert (\n"""  # assert\ny = 1', 'python')).toBe('x = """        \n"""          \ny = 1')
    expect(stripCode("fn f<'a>(x: &'a str) { let c = '{'; let s = r#\"assert!(\"#; }", 'rust')).toBe("fn f<'a>(x: &'a str) { let c = ' '; let s = r#\"        \"#; }")
    expect(stripCode('s := `t.Fatal(`; r := \'{\'', 'go')).toBe("s := `        `; r := ' '")
  })
  it('does not read a JSX closing tag as a regular expression', () => {
    const source = 'render(<A></A>); expect(x).toBe(1) // done'
    expect(stripCode(source, 'js')).toContain('expect(x).toBe(1)')
  })
})

describe('taggedTestStrength: JavaScript and TypeScript', () => {
  it('finds an asserting test from a title tag and from a comment tag', () => {
    const source = "describe('search', () => {\n  it('[spec:search/page-size] pages by 25', async () => {\n    expect(await page()).toHaveLength(25)\n  })\n  // spec: search/sort-order\n  test('sorts', () => { assert.deepStrictEqual(sort([2, 1]), [1, 2]) })\n})\n"
    expect(strength(source, 2, 'title', 'a.test.ts')).toBe('asserting')
    expect(strength(source, 5, 'comment', 'a.test.ts')).toBe('asserting')
  })
  it('calls a test hollow only when its body certainly cannot assert', () => {
    expect(strength("it('[spec:a/b] works', () => {})", 1, 'title', 'a.test.js')).toBe('hollow')
    expect(strength("it('[spec:a/b] works', async function () {\n  // expect(1).toBe(1)\n  const x = 'expect(2)'\n})", 1, 'title', 'a.test.js')).toBe('hollow')
    expect(strength("// spec: a/b\nit('declared only')", 1, 'comment', 'a.spec.mjs')).toBe('hollow')
    expect(strength("test(\n  'long title [spec:a/b]',\n  () => {\n  },\n)", 2, 'title', 'a.test.tsx')).toBe('hollow')
  })
  it('reports a test inside a skipped block as never running, at any depth, and one beside it as running', () => {
    expect(strength("describe.skip('wip', () => {\n  it('[spec:a/b] works', () => { expect(x).toBe(1) })\n})", 2, 'title', 'a.test.ts')).toBe('skipped')
    expect(strength("xdescribe('wip', () => {\n  describe('inner', () => {\n    // spec: a/b\n    it('works', () => { expect(x).toBe(1) })\n  })\n})", 3, 'comment', 'a.test.ts')).toBe('skipped')
    expect(strength("suite.skip('wip', function () {\n  test('[spec:a/b] works', () => { expect(x).toBe(1) })\n})", 2, 'title', 'a.test.ts')).toBe('skipped')
    // The skipped block closed before the test: it runs.
    expect(strength("describe.skip('old', () => {\n  it('x', () => { expect(1).toBe(1) })\n})\ndescribe('new', () => {\n  it('[spec:a/b] works', () => { expect(x).toBe(1) })\n})", 5, 'title', 'a.test.ts')).toBe('asserting')
    // A skipped block whose end cannot be followed may enclose the test: never called asserting.
    expect(strength("describe.skip('wip', () => {\n  it('[spec:a/b] works', () => { expect(x).toBe(1) })\n", 2, 'title', 'a.test.ts')).not.toBe('asserting')
  })
  it('reports skipped and todo tests as never running', () => {
    expect(strength("it.skip('[spec:a/b] works', () => { expect(1).toBe(1) })", 1, 'title', 'a.test.ts')).toBe('skipped')
    expect(strength("it.todo('[spec:a/b] works')", 1, 'title', 'a.test.ts')).toBe('skipped')
    expect(strength("// spec: a/b\nxit('works', () => { expect(1).toBe(1) })", 1, 'comment', 'a.test.ts')).toBe('skipped')
    expect(strength("describe.skip('[spec:a/b] group', () => { it('x', () => { expect(1).toBe(1) }) })", 1, 'title', 'a.test.ts')).toBe('skipped')
  })
  it('never guesses: a helper call, a named callback, an unparseable file or an unrelated line is not analysed', () => {
    expect(strength("it('[spec:a/b] works', () => { checkPageSize(25) })", 1, 'title', 'a.test.ts')).toBe('not-analysed')
    expect(strength("it('[spec:a/b] renders', () => render(App))", 1, 'title', 'a.test.ts')).toBe('not-analysed')
    expect(strength("it('[spec:a/b] works', pageSizeCase)", 1, 'title', 'a.test.ts')).toBe('not-analysed')
    expect(strength("it('[spec:a/b] works', () => { expect(1).toBe(1) })\nconst broken = 'open", 1, 'title', 'a.test.ts')).toBe('not-analysed')
    expect(strength("const note = '[spec:a/b]'\nconsole.log(note)", 1, 'title', 'a.test.ts')).toBe('not-analysed')
    expect(strength("it('[spec:a/b] works', () => {})", 9, 'title', 'a.test.ts')).toBe('not-analysed')
  })
  it('analyses a tagged describe block as a whole and a parametrised test', () => {
    expect(strength("describe('[spec:a/b] paging', () => {\n  it('pages', () => { expect(size()).toBe(25) })\n})", 1, 'title', 'a.test.ts')).toBe('asserting')
    expect(strength("it.each([1, 2])('[spec:a/b] case %s', value => { expect(value).toBeGreaterThan(0) })", 1, 'title', 'a.test.ts')).toBe('asserting')
    expect(strength("describe('[spec:a/b] paging', () => {\n})", 1, 'title', 'a.test.ts')).toBe('hollow')
  })
})

describe('taggedTestStrength: Python', () => {
  it('reads the indented body after the tagged def', () => {
    const source = '# spec: search/sort-order\ndef test_sort():\n    assert sort([2, 1]) == [1, 2]\n\n\n# spec: search/page-size\n@pytest.mark.parametrize("n", [1])\ndef test_page(n):\n    """Docstring."""\n    pass\n\ndef test_other():\n    assert True\n'
    expect(strength(source, 1, 'comment', 'tests/test_search.py')).toBe('asserting')
    expect(strength(source, 6, 'comment', 'tests/test_search.py')).toBe('hollow')
  })
  it('accepts unittest and pytest assertions and a tag in the docstring', () => {
    expect(strength('class T(unittest.TestCase):\n    def test_x(self):\n        """[spec:a/b] works"""\n        self.assertEqual(f(), 1)\n', 3, 'title', 'test_x.py')).toBe('asserting')
    expect(strength('# spec: a/b\ndef test_raises():\n    with pytest.raises(ValueError):\n        f()\n', 1, 'comment', 'test_x.py')).toBe('asserting')
    expect(strength('# spec: a/b\nasync def test_empty(): ...\n', 1, 'comment', 'test_x.py')).toBe('hollow')
  })
  it('reports a test of a class that is skipped as a whole, and not one of a class skipped on a condition', () => {
    const body = '    # spec: a/b\n    def test_x(self):\n        assert f() == 1\n'
    expect(strength('@pytest.mark.skip(reason="wip")\nclass TestCart:\n' + body, 3, 'comment', 'test_x.py')).toBe('skipped')
    expect(strength('@unittest.skip("wip")\nclass TestCart(unittest.TestCase):\n    def helper(self):\n        return 1\n\n' + body, 6, 'comment', 'test_x.py')).toBe('skipped')
    expect(strength('@pytest.mark.skipif(WINDOWS, reason="posix")\nclass TestCart:\n' + body, 3, 'comment', 'test_x.py')).toBe('asserting')
    expect(strength('@pytest.mark.skip\nclass TestOther:\n    def test_y(self):\n        assert 1\n\nclass TestCart:\n' + body, 7, 'comment', 'test_x.py')).toBe('asserting')
  })
  it('reports an unconditional skip, and leaves a conditional one and helper calls alone', () => {
    expect(strength('@pytest.mark.skip(reason="later")\n# spec: a/b\ndef test_x():\n    assert f() == 1\n', 2, 'comment', 'test_x.py')).toBe('skipped')
    expect(strength('# spec: a/b\n@unittest.skip("later")\ndef test_x():\n    assert f() == 1\n', 1, 'comment', 'test_x.py')).toBe('skipped')
    expect(strength('# spec: a/b\n@pytest.mark.skipif(sys.platform == "win32", reason="posix")\ndef test_x():\n    assert f() == 1\n', 1, 'comment', 'test_x.py')).toBe('asserting')
    expect(strength('# spec: a/b\ndef test_x():\n    check_page_size(25)\n', 1, 'comment', 'test_x.py')).toBe('not-analysed')
  })
  it('does not attribute a tag inside one test to the next one', () => {
    expect(strength('def test_a():\n    # spec: a/b\n    run()\n\ndef test_b():\n    pass\n', 2, 'comment', 'test_x.py')).toBe('not-analysed')
  })
})

describe('taggedTestStrength: Rust and Go', () => {
  it('Rust: asserting, hollow, ignored, should_panic and helper calls', () => {
    expect(strength('#[test]\n// spec: a/b\nfn pages() {\n    assert_eq!(size(), 25);\n}\n', 2, 'comment', 'tests/paging_test.rs')).toBe('asserting')
    expect(strength('// spec: a/b\n#[test]\npub(crate) fn pages() {\n    // assert!(true)\n    let _x = 1;\n}\n', 1, 'comment', 'src/paging_test.rs')).toBe('hollow')
    expect(strength('// spec: a/b\n#[test]\n#[ignore]\nfn pages() { assert!(true); }\n', 1, 'comment', 'a_test.rs')).toBe('skipped')
    expect(strength('#[test]\n#[should_panic(expected = "empty")]\n// spec: a/b\nfn pages() { page(0); }\n', 3, 'comment', 'a_test.rs')).toBe('asserting')
    expect(strength('// spec: a/b\n#[test]\nfn pages() { check(25); }\n', 1, 'comment', 'a_test.rs')).toBe('not-analysed')
    expect(strength('/// Demonstrates [spec:a/b]\n#[test]\nfn pages() {}\n', 1, 'title', 'a_test.rs')).toBe('hollow')
  })
  it('Go: asserting, hollow, skipped first statement and helper calls', () => {
    expect(strength('// spec: a/b\nfunc TestPages(t *testing.T) {\n\tif size() != 25 {\n\t\tt.Fatalf("got %d", size())\n\t}\n}\n', 1, 'comment', 'paging_test.go')).toBe('asserting')
    expect(strength('// spec: a/b\nfunc TestPages(t *testing.T) {\n\t// t.Fatal("x")\n}\n', 1, 'comment', 'paging_test.go')).toBe('hollow')
    expect(strength('// spec: a/b\nfunc TestPages(t *testing.T) {\n\tt.Skip("later")\n\tt.Fatal("x")\n}\n', 1, 'comment', 'paging_test.go')).toBe('skipped')
    expect(strength('// spec: a/b\nfunc (s *Suite) TestPages() {\n\ts.Require().Equal(25, size())\n}\n', 1, 'comment', 'paging_test.go')).toBe('not-analysed')
    expect(strength('// spec: a/b\nfunc TestPages(t *testing.T) {\n\trequire.Equal(t, 25, size())\n}\n', 1, 'comment', 'paging_test.go')).toBe('asserting')
  })
  it('does not analyse other languages', () => {
    expect(ecosystemOf('spec/paging_spec.rb')).toBeUndefined()
    expect(strength('# spec: a/b\nit "pages" do\nend\n', 1, 'comment', 'spec/paging_spec.rb')).toBe('not-analysed')
  })
})

describe('weakening', () => {
  it('reports every recognised assertion removed, test cases removed and skip / only markers added', () => {
    const before = "it('a', () => { expect(f()).toBe(1) })\nit('b', () => { expect(g()).toBe(2) })\n"
    expect(weakening(before, "it('a', () => { f() })\nit('b', () => { g() })\n", 'js')).toEqual([{ kind: 'assertions-removed', before: 2, after: 0 }])
    expect(weakening(before, "it('a', () => { expect(f()).toBe(1) })\n", 'js')).toEqual([{ kind: 'tests-removed', before: 2, after: 1 }])
    expect(weakening(before, before.replace("it('b'", "it.skip('b'"), 'js')).toEqual([{ kind: 'skip-added', before: 0, after: 1 }])
    expect(weakening(before, before.replace("it('a'", "it.only('a'"), 'js')).toEqual([{ kind: 'only-added', before: 0, after: 1 }])
    expect(weakening(before, before.replace("it('b'", "xit('b'"), 'js')).toEqual([{ kind: 'skip-added', before: 0, after: 1 }])
  })
  it('is silent for a stronger or merely different file, and for a commented-out change', () => {
    const before = "it('a', () => { expect(f()).toBe(1) })\n"
    expect(weakening(before, before + "it('b', () => { expect(g()).toBe(2) })\n", 'js')).toEqual([])
    expect(weakening(before, "// it.skip('a')\n" + before.replace('toBe(1)', 'toEqual(1)'), 'js')).toEqual([])
    // Fewer assertions is not, by itself, a certain weakening.
    expect(weakening("it('a', () => { expect(f()).toBe(1); expect(g()).toBe(2) })\n", "it('a', () => { expect(h()).toEqual([1, 2]) })\n", 'js')).toEqual([])
  })
  it('covers Python, Rust and Go markers', () => {
    expect(weakening('def test_a():\n    assert f() == 1\n', '@pytest.mark.skip\ndef test_a():\n    f()\n', 'python')).toEqual([{ kind: 'assertions-removed', before: 1, after: 0 }, { kind: 'skip-added', before: 0, after: 1 }])
    expect(weakening('def test_a():\n    assert f() == 1\n', '@pytest.mark.skipif(WINDOWS, reason="x")\ndef test_a():\n    assert f() == 1\n', 'python')).toEqual([])
    expect(weakening('#[test]\nfn a() { assert!(f()); }\n#[test]\nfn b() { assert!(g()); }\n', '#[test]\n#[ignore]\nfn a() { assert!(f()); }\n', 'rust')).toEqual([{ kind: 'tests-removed', before: 2, after: 1 }, { kind: 'skip-added', before: 0, after: 1 }])
    expect(weakening('func TestA(t *testing.T) {\n\tt.Error("x")\n}\n', 'func TestA(t *testing.T) {\n\tt.Skip("later")\n}\n', 'go')).toEqual([{ kind: 'assertions-removed', before: 1, after: 0 }, { kind: 'skip-added', before: 0, after: 1 }])
  })
  it('gives no answer when a version cannot be read', () => {
    expect(weakening("it('a', () => { expect(1).toBe(1) })", "it('a", 'js')).toBeUndefined()
    expect(strengthCounts("it('a", 'js')).toBeUndefined()
  })
})

describe('lineSimilarity', () => {
  it('is 1 for a move, high for a move with edits and low for unrelated files', () => {
    const before = 'import x\n\nit("a")\nit("b")\nit("c")\nit("d")\n'
    expect(lineSimilarity(before, before)).toBe(1)
    expect(lineSimilarity(before, before.replace('import x', 'import y'))).toBe(0.8)
    expect(lineSimilarity(before, 'something else\n')).toBe(0)
    expect(lineSimilarity('', before)).toBe(0)
  })
})
