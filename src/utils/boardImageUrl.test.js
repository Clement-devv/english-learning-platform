import { expect, it } from 'vitest';
import { boardImageUrl } from './boardImageUrl';

it.each([
  '/uploads/branding/_platform/board-123-abcdef01.png',
  '/uploads/branding/_platform/cloud/board-123-abcdef01.png',
])('loads %s from the configured API host', path => {
  expect(boardImageUrl(path, 'https://api.example.test/api/v1')).toBe('https://api.example.test' + path);
});

it('preserves externally hosted board images', () => {
  const url = 'https://images.example.test/announcement.jpg';
  expect(boardImageUrl(url, 'https://api.example.test')).toBe(url);
});
