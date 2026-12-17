import assert from 'node:assert/strict';
import { plural, formatCount } from '../src/lib/formatters.js';

// Regular nouns: 0, 1, 2, 10
assert.equal(plural(0, 'item'), 'items');
assert.equal(plural(1, 'item'), 'item');
assert.equal(plural(2, 'item'), 'items');
assert.equal(plural(10, 'item'), 'items');

assert.equal(formatCount(0, 'item'), '0 items');
assert.equal(formatCount(1, 'item'), '1 item');
assert.equal(formatCount(2, 'item'), '2 items');

assert.equal(formatCount(1, 'view'), '1 view');
assert.equal(formatCount(5, 'view'), '5 views');
assert.equal(formatCount(1, 'save'), '1 save');
assert.equal(formatCount(0, 'save'), '0 saves');
assert.equal(formatCount(1, 'photo'), '1 photo');
assert.equal(formatCount(4, 'photo'), '4 photos');

// Irregular plurals
assert.equal(formatCount(1, 'search', 'searches'), '1 search');
assert.equal(formatCount(3, 'search', 'searches'), '3 searches');
assert.equal(formatCount(1, 'category', 'categories'), '1 category');
assert.equal(formatCount(7, 'category', 'categories'), '7 categories');
assert.equal(formatCount(1, 'enquiry', 'enquiries'), '1 enquiry');
assert.equal(formatCount(0, 'enquiry', 'enquiries'), '0 enquiries');
assert.equal(formatCount(1, 'person', 'people'), '1 person');
assert.equal(formatCount(2, 'person', 'people'), '2 people');

// Capitalization preserved
assert.equal(plural(1, 'Item'), 'Item');
assert.equal(plural(2, 'Item'), 'Items');
assert.equal(formatCount(1, 'Unread Message', 'Unread Messages'), '1 Unread Message');

console.log('ALL P5 PLURALIZATION UNIT TESTS PASSED!');
