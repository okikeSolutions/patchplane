import { expect, it } from 'bun:test'

it('example unit test that should be banned', () => {
  expect(1 + 1).toBe(2)
})

it('Given a fake title, When nothing structured runs, Then lint still catches it', () => {
  const renderedText = 'Hello'
  expect(renderedText).toContain('Hello')
})
