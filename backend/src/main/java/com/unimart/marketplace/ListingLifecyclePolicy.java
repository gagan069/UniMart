package com.unimart.marketplace;

import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;
import com.unimart.model.PendingEditRecord;

/**
 * Centralized server-side state machine and authorization policy for listing moderation
 * and seller lifecycle transitions.
 */
public final class ListingLifecyclePolicy {
  private ListingLifecyclePolicy() {}

  public static void requireVerifiedOwner(ListingRecord listing, AuthUser actor) {
    if (actor == null || !actor.isActive() || !actor.isEmailVerified()) {
      throw ApiException.unauthorized("UNAUTHENTICATED", "Verified active account is required.");
    }
    if (listing.sellerId() != actor.id()) {
      throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can perform this action.");
    }
  }

  public static void requireAdminCanModerateListing(ListingRecord listing, AuthUser admin) {
    if (admin == null || !admin.isActive() || !admin.isEmailVerified() || !admin.isAdmin()) {
      throw ApiException.forbidden("ADMIN_REQUIRED", "Administrator privileges are required.");
    }
    if (listing.deletedAt() != null) {
      throw ApiException.conflict("LISTING_ALREADY_REMOVED", "Listing has already been removed.");
    }
    if (listing.sellerId() == admin.id()) {
      throw ApiException.forbidden(
          "SELF_MODERATION_FORBIDDEN",
          "Administrators cannot moderate or self-approve their own listings."
      );
    }
  }

  public static void requireEligibleForInitialApproval(ListingRecord listing, int expectedVersion) {
    if (!"pending".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Only pending listings can be approved (current status: " + listing.status() + ")."
      );
    }
    if (listing.version() != expectedVersion) {
      throw ApiException.conflict(
          "STALE_REVIEW_VERSION",
          "Listing changed since review opened (expected version " + listing.version() + ")."
      );
    }
  }

  public static void requireEligibleForInitialRejection(ListingRecord listing, int expectedVersion) {
    if (!"pending".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Only pending listings can be rejected (current status: " + listing.status() + ")."
      );
    }
    if (listing.version() != expectedVersion) {
      throw ApiException.conflict(
          "STALE_REVIEW_VERSION",
          "Listing changed since review opened (expected version " + listing.version() + ")."
      );
    }
  }

  public static void requireEligibleForSold(ListingRecord listing, int expectedVersion) {
    if (listing.deletedAt() != null) {
      throw ApiException.conflict("LISTING_ALREADY_REMOVED", "Deleted listings cannot change availability.");
    }
    if (!"approved".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Only approved listings can be marked as sold (current status: " + listing.status() + ")."
      );
    }
    if (listing.version() != expectedVersion) {
      throw ApiException.conflict(
          "STALE_LISTING_VERSION",
          "Listing changed since last read (expected version " + listing.version() + ")."
      );
    }
  }

  public static void requireEligibleForRelist(ListingRecord listing, int expectedVersion) {
    if (listing.deletedAt() != null || listing.removalReason() != null) {
      throw ApiException.conflict("LISTING_REMOVED", "Removed listings cannot be relisted.");
    }
    if (!"sold".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Only sold listings can be relisted (current status: " + listing.status() + ")."
      );
    }
    if (listing.lastApprovedAt() == null) {
      throw ApiException.conflict(
          "MODERATION_APPROVAL_REQUIRED",
          "Listing lacks prior administrative approval and cannot be relisted directly."
      );
    }
    if (listing.version() != expectedVersion) {
      throw ApiException.conflict(
          "STALE_LISTING_VERSION",
          "Listing changed since last read (expected version " + listing.version() + ")."
      );
    }
  }

  public static void requireEligibleForResubmit(ListingRecord listing, int expectedVersion) {
    if (listing.deletedAt() != null || listing.removalReason() != null) {
      throw ApiException.conflict("LISTING_REMOVED", "Removed listings cannot be resubmitted.");
    }
    if (!"rejected".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Only rejected listings can use resubmit (current status: " + listing.status() + ")."
      );
    }
    if (listing.version() != expectedVersion) {
      throw ApiException.conflict(
          "STALE_LISTING_VERSION",
          "Listing changed since last read (expected version " + listing.version() + ")."
      );
    }
  }

  public static void requireEligibleForPendingEditReview(
      ListingRecord listing,
      PendingEditRecord edit,
      int expectedListingVersion,
      int expectedProposalVersion
  ) {
    if (edit == null || !"pending".equals(edit.reviewStatus())) {
      throw new ApiException(404, "Not Found", "PENDING_EDIT_NOT_FOUND", "No active pending edit proposal exists for this listing.");
    }
    if (!"approved".equals(listing.status()) && !"sold".equals(listing.status())) {
      throw ApiException.conflict(
          "INVALID_STATUS_TRANSITION",
          "Pending edit cannot be applied to listing in status " + listing.status() + "."
      );
    }
    if (listing.version() != expectedListingVersion || edit.proposalVersion() != expectedProposalVersion) {
      throw ApiException.conflict(
          "STALE_REVIEW_VERSION",
          "Listing or pending edit proposal changed since you opened it. Refresh and review the latest version."
      );
    }
  }

  public static String statusAfterPendingEditApproval(String currentListingStatus) {
    return "sold".equals(currentListingStatus) ? "sold" : "approved";
  }
}
