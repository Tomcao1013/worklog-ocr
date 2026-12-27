const MAX_ALIAS_PATTERN_LEN = 128
const MAX_ALIAS_INPUT_LEN = 500
const MAX_NFA_STATES = 256

function normalizeDigits(value: string) {
  return value.replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xff10))
}

type Predicate = (char: string) => boolean
type State = { op: 'char'; test: Predicate; next: number }
  | { op: 'split'; next: number; other: number }
  | { op: '^' | '$' | 'skip'; next: number }
  | { op: 'accept' }
// A fragment emits its states backwards, given the continuation after it.
type Fragment = (next: number) => number
const digit: Predicate = c => c >= '0' && c <= '9'
const space: Predicate = c => /[\p{White_Space}\u001c-\u001f]/u.test(c)
const word: Predicate = c => digit(c) || (c >= 'a' && c <= 'z') || c === '_'

function compile(rawPattern: string) {
  if (Array.from(rawPattern).length > MAX_ALIAS_PATTERN_LEN) throw new SyntaxError('别名正则不能超过 128 个字符')
  const chars = Array.from(normalizeDigits(rawPattern))
  let i = 0
  const peek = () => chars[i] ?? ''
  function take(token: string) {
    if (peek() !== token) return false
    i++
    return true
  }
  const states: State[] = [{ op: 'accept' }]
  function emit(state: State) {
    if (states.length >= MAX_NFA_STATES) throw new SyntaxError('别名正则不能超过 256 个状态')
    return states.push(state) - 1
  }

  function character(): string | Predicate {
    if (!take('\\')) return chars[i++].toLowerCase()
    const c = chars[i++]
    if (c === 'd') return digit
    if (c === 'D') return ch => !digit(ch)
    if (c === 's') return space
    if (c === 'S') return ch => !space(ch)
    if (c === 'w') return word
    if (c === 'W') return ch => !word(ch)
    if (!c || !'\\.*+?()[]{}|^$-'.includes(c)) throw new SyntaxError('不支持的转义或反向引用')
    return c
  }
  function predicate(item: string | Predicate): Predicate {
    return typeof item === 'string' ? c => c === item : item
  }
  function characterClass(): Predicate {
    const negate = take('^')
    const tests: Predicate[] = []
    while (peek() && peek() !== ']') {
      const first = character()
      if (peek() === '-' && chars[i + 1] && chars[i + 1] !== ']') {
        i++
        const last = character()
        if (typeof first !== 'string' || typeof last !== 'string' || first.codePointAt(0)! > last.codePointAt(0)!) {
          throw new SyntaxError('字符范围无效')
        }
        tests.push(c => first.codePointAt(0)! <= c.codePointAt(0)! && c.codePointAt(0)! <= last.codePointAt(0)!)
      } else tests.push(predicate(first))
    }
    if (!tests.length || !take(']')) throw new SyntaxError('字符集为空或缺少 ]')
    return c => tests.some(test => test(c)) !== negate
  }
  function count() {
    const start = i
    while (digit(peek())) i++
    const n = Number(chars.slice(start, i).join(''))
    if (start === i || n > 20) throw new SyntaxError('重复次数须为 0 至 20')
    return n
  }
  function quantified(atom: Fragment): Fragment {
    let min = 0, max = Infinity
    if (take('+')) min = 1
    else if (take('?')) max = 1
    else if (take('{')) {
      min = count()
      max = take(',') ? (peek() === '}' ? Infinity : count()) : min
      if (!take('}') || max < min) throw new SyntaxError('重复范围无效')
    } else if (!take('*')) return atom
    return next => {
      if (max === 0) return emit({ op: 'skip', next })
      if (max === Infinity) {
        const loop = { op: 'split' as const, next, other: -1 }
        const index = emit(loop)
        loop.other = atom(index)
        next = min ? loop.other : index
        for (let j = 1; j < min; j++) next = atom(next)
      } else {
        for (let j = min; j < max; j++) next = emit({ op: 'split', next, other: atom(next) })
        for (let j = 0; j < min; j++) next = atom(next)
      }
      return next
    }
  }
  function sequence(): Fragment {
    const terms: Fragment[] = []
    while (peek() && peek() !== ')' && peek() !== '|') {
      const op = peek()
      if (take('^') || take('$')) {
        terms.push(next => emit({ op: op as '^' | '$', next }))
        continue
      }
      let atom: Fragment
      if (take('(')) {
        atom = expression()
        if (!take(')')) throw new SyntaxError('缺少右括号')
      } else {
        if ('*+?{}]'.includes(op)) throw new SyntaxError('量词或括号位置无效')
        const test = take('.') ? () => true : take('[') ? characterClass() : predicate(character())
        atom = next => emit({ op: 'char', test, next })
      }
      terms.push(quantified(atom))
    }
    if (!terms.length) return next => emit({ op: 'skip', next })
    return next => terms.reduceRight((end, term) => term(end), next)
  }
  function expression(): Fragment {
    let branch = sequence()
    while (take('|')) {
      const left = branch, right = sequence()
      branch = next => emit({ op: 'split', next: left(next), other: right(next) })
    }
    return branch
  }
  const root = expression()
  if (peek()) throw new SyntaxError('多余的右括号')
  return { states, start: root(0) }
}

function search({ states, start }: ReturnType<typeof compile>, text: string) {
  const chars = Array.from(text)
  const seen = new Uint16Array(states.length)
  let active: number[] = [], next: number[] = []
  for (let pos = 0; pos <= chars.length; pos++) {
    // Start a search at every offset, visiting each state only once per offset.
    active.push(start)
    while (active.length) {
      const index = active.pop()!
      if (seen[index] === pos + 1) continue
      seen[index] = pos + 1
      const state = states[index]
      switch (state.op) {
        case 'accept': return true
        case 'char': if (pos < chars.length && state.test(chars[pos])) next.push(state.next); break
        case 'split': active.push(state.next, state.other); break
        case 'skip': active.push(state.next); break
        case '^': if (pos === 0) active.push(state.next); break
        case '$': if (pos === chars.length) active.push(state.next); break
      }
    }
    const empty = active
    active = next
    next = empty
  }
  return false
}

function checkedPattern(rawPattern: string) {
  try {
    return { valid: true as const, nfa: compile(rawPattern) }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { valid: false as const, error: error.message }
  }
}

export function validateAliasPattern(rawPattern: string): { valid: boolean; error?: string } {
  const result = checkedPattern(rawPattern)
  return result.valid ? { valid: true } : result
}

export function testAliasRule(rawPattern: string, canonicalValue: string, sampleInput: string): {
  valid: boolean; matched: boolean; output: string; error?: string; legacyFallback?: boolean
} {
  const result = checkedPattern(rawPattern)
  const limit = (s: string) => Array.from(s.slice(0, MAX_ALIAS_INPUT_LEN * 2)).slice(0, MAX_ALIAS_INPUT_LEN).join('')
  const cleaned = sampleInput.replace(/[\s\p{White_Space}\u001c-\u001f]+/gu, ' ').trim()
  if (!cleaned) {
    return { valid: result.valid, matched: false, legacyFallback: false, output: '', error: result.error }
  }
  const text = limit(normalizeDigits(limit(cleaned)).toLowerCase())
  const canonical = canonicalValue.trim()
  if (!result.valid) {
    const pattern = normalizeDigits(rawPattern).toLowerCase()
    const matched = !!pattern && text.includes(pattern)
    return { ...result, matched, legacyFallback: matched, output: matched ? canonical : sampleInput }
  }
  const eligible = !!rawPattern && !!canonical && !/no\.?\s*\p{Nd}{6,8}/u.test(text)
  let matched = eligible && search(result.nfa, text)
  // Mirror _header_matches: separate header fields may arrive in any order.
  if (eligible && !matched && rawPattern.includes('.*')) {
    const parts = rawPattern.split('.*').map(part => part.trim()).filter(Boolean)
    matched = parts.length > 0 && parts.every(part => {
      const fragment = checkedPattern(part)
      return fragment.valid && search(fragment.nfa, text)
    })
  }
  return { valid: true, matched, output: matched ? canonical : sampleInput }
}
