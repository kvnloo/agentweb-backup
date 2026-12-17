/** ENG-3401: which sessions' latest turn a person started in the app (an agent may write to somebody who replied only then). */
import { isPersonTurn, notePersonTurn, resetPersonTurns } from '../personTurnMarker';

beforeEach(() => resetPersonTurns());

it('a turn a person started is one; an MCP self-call is not; a session never seen is not', () => {
  notePersonTurn('s1', true);
  notePersonTurn('s2', false);
  expect(isPersonTurn('s1')).toBe(true);
  expect(isPersonTurn('s2')).toBe(false);
  expect(isPersonTurn('s3')).toBe(false);
});

it('the next turn replaces the mark: a self-call after a person\'s turn is not directed, and the other way round', () => {
  notePersonTurn('s1', true);
  notePersonTurn('s1', false);
  expect(isPersonTurn('s1')).toBe(false);
  notePersonTurn('s1', true);
  expect(isPersonTurn('s1')).toBe(true);
});

it('empty or missing ids are never a person\'s turn', () => {
  notePersonTurn('', true);
  expect(isPersonTurn('')).toBe(false);
  expect(isPersonTurn(undefined)).toBe(false);
  expect(isPersonTurn(null)).toBe(false);
});

it('kept to 20,000 sessions: the oldest is dropped (and then counts as not directed), a re-marked one moves to the end', () => {
  notePersonTurn('first', true);
  notePersonTurn('second', true);
  for (let i = 0; i < 19_998; i++) notePersonTurn(`s${i}`, true);
  notePersonTurn('first', true); // re-marked: now the newest
  notePersonTurn('one-more', true);
  expect(isPersonTurn('second')).toBe(false);
  expect(isPersonTurn('first')).toBe(true);
  expect(isPersonTurn('one-more')).toBe(true);
  expect(isPersonTurn('s0')).toBe(true);
});
