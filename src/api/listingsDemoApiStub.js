const disabledError = () => {
  throw new Error('Demo marketplace API is disabled in this build.');
};

export const listingsApi = {
  getListings: disabledError,
  getListingById: disabledError,
  createListing: disabledError,
  updateListing: disabledError,
  deleteListing: disabledError,
  approveListing: disabledError,
  rejectListing: disabledError
};

export default listingsApi;
