import assert from 'node:assert/strict';
import module from 'node:module';

// Register lightweight stub loader for Vite static image imports in Node ESM tests
const assetLoaderSource = `
  export async function load(url, context, nextLoad) {
    if (/\\.(jpg|jpeg|png|webp|woff2|css)(\\?.*)?$/i.test(url)) {
      return { shortCircuit: true, format: 'module', source: 'export default "stub-asset";' };
    }
    if (url.endsWith('/src/lib/demoMode.js')) {
      return { shortCircuit: true, format: 'module', source: 'export const IS_DEMO_MODE = false;' };
    }
    return nextLoad(url, context);
  }
`;
module.register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource).toString('base64')}`);

const { configureStore } = await import('@reduxjs/toolkit');
const {
  default: wishlistReducer,
  clearWishlist,
  fetchWishlist,
  removeWishlistItem,
  toggleWishlistItem
} = await import('../src/store/slices/wishlistSlice.js');

function createWishlistTestStore() {
  return configureStore({
    reducer: { wishlist: wishlistReducer }
  });
}

function run() {
  const results = [];
  const pass = (name, cond) => {
    assert.ok(cond, name);
    results.push(name);
  };

  // 1. Fetch starts -> Save succeeds first -> Older fetch resolves with [] -> Saved item must persist
  {
    const store = createWishlistTestStore();
    store.dispatch(fetchWishlist.pending('fetch-1', '101'));
    const startEpoch = store.getState().wishlist.accountEpoch;

    store.dispatch(toggleWishlistItem.pending('op-save-42', { userId: '101', listingId: '42' }));
    store.dispatch(
      toggleWishlistItem.fulfilled(
        {
          listingId: '42',
          userId: '101',
          startEpoch,
          stale: false,
          saved: true,
          listing: { id: '42', title: 'Race Save Item' },
          message: 'Saved'
        },
        'op-save-42',
        { userId: '101', listingId: '42' }
      )
    );
    assert.deepEqual(store.getState().wishlist.items, ['42']);

    store.dispatch(
      fetchWishlist.fulfilled(
        { listingIds: [], entries: [], userId: '101', startEpoch },
        'fetch-1',
        '101'
      )
    );
    pass(
      'Fetch starts -> Save completes -> Stale fetch resolves: saved item stays in wishlist',
      store.getState().wishlist.items.includes('42') &&
        store.getState().wishlist.entries.some((e) => String(e.id) === '42')
    );
  }

  // 2. Fetch starts -> Removal succeeds first -> Older fetch resolves with ['77'] -> Removed item stays removed
  {
    const store = createWishlistTestStore();
    store.dispatch(fetchWishlist.pending('fetch-a', '101'));
    const startEpoch = store.getState().wishlist.accountEpoch;
    store.dispatch(
      fetchWishlist.fulfilled(
        { listingIds: ['77'], entries: [{ id: '77', title: 'Stale Saved' }], userId: '101', startEpoch },
        'fetch-a',
        '101'
      )
    );

    store.dispatch(fetchWishlist.pending('fetch-b', '101'));
    store.dispatch(removeWishlistItem.pending('op-rem-77', { userId: '101', listingId: '77' }));
    store.dispatch(
      removeWishlistItem.fulfilled(
        { listingId: '77', userId: '101', startEpoch, stale: false },
        'op-rem-77',
        { userId: '101', listingId: '77' }
      )
    );
    assert.deepEqual(store.getState().wishlist.items, []);

    store.dispatch(
      fetchWishlist.fulfilled(
        { listingIds: ['77'], entries: [{ id: '77', title: 'Stale Saved' }], userId: '101', startEpoch },
        'fetch-b',
        '101'
      )
    );
    pass(
      'Fetch starts -> Removal completes -> Stale fetch resolves: removed item stays absent',
      !store.getState().wishlist.items.includes('77') &&
        store.getState().wishlist.entries.length === 0
    );
  }

  // 3. Missing / superseded requestId must NEVER accept an obsolete toggle or removal response
  {
    const store = createWishlistTestStore();
    store.dispatch(fetchWishlist.pending('fetch-2', '101'));
    const epoch = store.getState().wishlist.accountEpoch;
    store.dispatch(fetchWishlist.fulfilled({ listingIds: [], entries: [], userId: '101', startEpoch: epoch }, 'fetch-2', '101'));

    store.dispatch(
      toggleWishlistItem.fulfilled(
        {
          listingId: '88',
          userId: '101',
          startEpoch: epoch,
          stale: false,
          saved: true,
          listing: { id: '88', title: 'Ghost Item' }
        },
        'missing-req-id',
        { userId: '101', listingId: '88' }
      )
    );
    pass(
      'Missing operation requestId cannot inject obsolete toggle into wishlist state',
      !store.getState().wishlist.items.includes('88')
    );

    store.dispatch(toggleWishlistItem.pending('op-keep-99', { userId: '101', listingId: '99' }));
    store.dispatch(
      toggleWishlistItem.fulfilled(
        { listingId: '99', userId: '101', startEpoch: epoch, stale: false, saved: true, listing: { id: '99' } },
        'op-keep-99',
        { userId: '101', listingId: '99' }
      )
    );
    store.dispatch(removeWishlistItem.pending('op-rem-missing', { userId: '101', listingId: '99' }));
    store.dispatch(clearWishlist());
    const epoch2 = store.getState().wishlist.accountEpoch;
    store.dispatch(fetchWishlist.pending('fetch-3', '101'));
    store.dispatch(
      fetchWishlist.fulfilled(
        { listingIds: ['99'], entries: [{ id: '99' }], userId: '101', startEpoch: epoch2 },
        'fetch-3',
        '101'
      )
    );
    store.dispatch(
      removeWishlistItem.fulfilled(
        { listingId: '99', userId: '101', startEpoch: epoch, stale: false },
        'op-rem-missing',
        { userId: '101', listingId: '99' }
      )
    );
    pass(
      'Obsolete removal across clearWishlist/epoch bump or missing requestId cannot remove current item',
      store.getState().wishlist.items.includes('99')
    );
  }

  console.log(`M7 Redux Wishlist Race Unit Suite passed (${results.length} checks):`);
  results.forEach((r) => console.log(`  PASS ${r}`));
}

run();
