import { defineConnector, equals, numberBetween } from './kit'

export default defineConnector({
  piece: 'math-helper',
  section: 'Text and data',
  actions: [
    'addition_math',
    'subtraction_math',
    'multiplication_math',
    'division_math',
    'modulo_math',
    'generateRandom_math',
  ],
  tests: [
    { action: 'addition_math', input: { first_number: 2, second_number: 3 }, check: equals(5) },
    { action: 'subtraction_math', input: { first_number: 4, second_number: 10 }, check: equals(6) },
    { action: 'multiplication_math', input: { first_number: 6, second_number: 7 }, check: equals(42) },
    { action: 'division_math', input: { first_number: 10, second_number: 4 }, check: equals(2.5) },
    { action: 'modulo_math', input: { first_number: 10, second_number: 3 }, check: equals(1) },
    { action: 'generateRandom_math', input: { first_number: 1, second_number: 10 }, check: numberBetween(1, 10) },
  ],
})
