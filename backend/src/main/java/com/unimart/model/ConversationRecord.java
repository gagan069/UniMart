package com.unimart.model;

import com.unimart.marketplace.ListingCatalog;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Authoritative persistent buyer-seller conversation record joined with participant display metadata
 * and live listing companion fields (never exposing private pending edits or private user emails).
 */
public record ConversationRecord(
    long id,
    long listingId,
    long buyerId,
    long sellerId,
    long nextMessageSeq,
    Long lastMessageId,
    long lastMessageSeq,
    Long lastMessageSenderId,
    String lastMessagePreview,
    Instant lastMessageAt,
    Instant lastActivityAt,
    long buyerLastReadSeq,
    Instant buyerLastReadAt,
    int buyerUnreadCount,
    long sellerLastReadSeq,
    Instant sellerLastReadAt,
    int sellerUnreadCount,
    Instant createdAt,
    Instant updatedAt,
    String buyerName,
    String buyerDepartment,
    String buyerAccountStatus,
    String sellerName,
    String sellerDepartment,
    String sellerAccountStatus,
    String listingTitle,
    String listingCategoryId,
    String listingSubcategoryId,
    String listingCondition,
    BigDecimal listingPrice,
    BigDecimal listingOriginalPrice,
    String listingMeetupSpot,
    String listingStatus,
    Instant listingDeletedAt,
    String listingRemovalReason,
    Long listingPrimaryPhotoId,
    boolean listingPrimaryHasThumb,
    long lastMutationRev,
    boolean lastMessageDeleted,
    long clearedThroughSeq,
    boolean archived,
    Instant archivedAt
) {
  public ConversationRecord(
      long id,
      long listingId,
      long buyerId,
      long sellerId,
      long nextMessageSeq,
      Long lastMessageId,
      long lastMessageSeq,
      Long lastMessageSenderId,
      String lastMessagePreview,
      Instant lastMessageAt,
      Instant lastActivityAt,
      long buyerLastReadSeq,
      Instant buyerLastReadAt,
      int buyerUnreadCount,
      long sellerLastReadSeq,
      Instant sellerLastReadAt,
      int sellerUnreadCount,
      Instant createdAt,
      Instant updatedAt,
      String buyerName,
      String buyerDepartment,
      String buyerAccountStatus,
      String sellerName,
      String sellerDepartment,
      String sellerAccountStatus,
      String listingTitle,
      String listingCategoryId,
      String listingSubcategoryId,
      String listingCondition,
      BigDecimal listingPrice,
      BigDecimal listingOriginalPrice,
      String listingMeetupSpot,
      String listingStatus,
      Instant listingDeletedAt,
      String listingRemovalReason,
      Long listingPrimaryPhotoId,
      boolean listingPrimaryHasThumb
  ) {
    this(
        id, listingId, buyerId, sellerId, nextMessageSeq, lastMessageId, lastMessageSeq,
        lastMessageSenderId, lastMessagePreview, lastMessageAt, lastActivityAt,
        buyerLastReadSeq, buyerLastReadAt, buyerUnreadCount,
        sellerLastReadSeq, sellerLastReadAt, sellerUnreadCount,
        createdAt, updatedAt,
        buyerName, buyerDepartment, buyerAccountStatus,
        sellerName, sellerDepartment, sellerAccountStatus,
        listingTitle, listingCategoryId, listingSubcategoryId, listingCondition,
        listingPrice, listingOriginalPrice, listingMeetupSpot, listingStatus,
        listingDeletedAt, listingRemovalReason, listingPrimaryPhotoId, listingPrimaryHasThumb,
        0L, false, 0L, false, null
    );
  }
  public boolean isParticipant(long userId) {
    return buyerId == userId || sellerId == userId;
  }

  public long otherParticipantId(long viewerUserId) {
    return viewerUserId == buyerId ? sellerId : buyerId;
  }

  public long myLastReadSeq(long viewerUserId) {
    return viewerUserId == buyerId ? buyerLastReadSeq : sellerLastReadSeq;
  }

  public long otherParticipantLastReadSeq(long viewerUserId) {
    return viewerUserId == buyerId ? sellerLastReadSeq : buyerLastReadSeq;
  }

  public int unreadCountFor(long viewerUserId) {
    return viewerUserId == buyerId ? buyerUnreadCount : sellerUnreadCount;
  }

  public String otherParticipantAccountStatus(long viewerUserId) {
    return viewerUserId == buyerId ? sellerAccountStatus : buyerAccountStatus;
  }

  public boolean canSendMessages(long viewerUserId) {
    return sendDisabledReason(viewerUserId) == null;
  }

  public String sendDisabledReason(long viewerUserId) {
    if (listingDeletedAt != null) {
      return listingRemovalReason != null
          ? "This listing was removed by moderation. Message history remains available."
          : "This listing was deleted by the seller. Message history remains available.";
    }
    if (!"approved".equals(listingStatus) && !"sold".equals(listingStatus)) {
      return "This listing is currently unavailable for messaging.";
    }
    String otherStatus = otherParticipantAccountStatus(viewerUserId);
    if (!"active".equalsIgnoreCase(otherStatus)) {
      return "The other participant's account is currently unavailable.";
    }
    return null;
  }

  public Map<String, Object> toResponseMap(long viewerUserId) {
    boolean viewerIsBuyer = viewerUserId == buyerId;
    long otherId = viewerIsBuyer ? sellerId : buyerId;
    String rawOtherName = viewerIsBuyer ? sellerName : buyerName;
    String safeOtherName = (rawOtherName == null || rawOtherName.isBlank()) ? "Campus Member" : rawOtherName;
    String rawOtherDept = viewerIsBuyer ? sellerDepartment : buyerDepartment;
    String safeOtherDept = (rawOtherDept == null || rawOtherDept.isBlank()) ? "Chitkara Campus Member" : rawOtherDept;
    String otherStatus = viewerIsBuyer ? sellerAccountStatus : buyerAccountStatus;
    String avatarChar = safeOtherName.substring(0, 1).toUpperCase();

    Map<String, Object> participant = new LinkedHashMap<>();
    participant.put("id", otherId);
    participant.put("name", safeOtherName);
    participant.put("displayName", safeOtherName);
    participant.put("department", safeOtherDept);
    participant.put("roleLabel", viewerIsBuyer ? "Seller" : "Buyer");
    participant.put("avatar", avatarChar);
    participant.put("badge", avatarChar);
    participant.put("accountStatus", otherStatus);

    boolean sendAllowed = canSendMessages(viewerUserId);
    String disabledReason = sendDisabledReason(viewerUserId);

    Map<String, Object> listing = buildSafeListingCompanion(viewerIsBuyer, sendAllowed);

    boolean isClearedAll = clearedThroughSeq >= lastMessageSeq && lastMessageSeq > 0;
    String effectivePreview = isClearedAll
        ? ""
        : (lastMessageDeleted ? "This message was deleted." : lastMessagePreview);

    Map<String, Object> lastMessage = null;
    if (lastMessageId != null && !isClearedAll) {
      lastMessage = new LinkedHashMap<>();
      lastMessage.put("id", lastMessageId);
      lastMessage.put("conversationSeq", lastMessageSeq);
      lastMessage.put("senderId", lastMessageSenderId);
      lastMessage.put("isMine", lastMessageSenderId != null && lastMessageSenderId == viewerUserId);
      lastMessage.put("preview", effectivePreview);
      lastMessage.put("deletedForEveryone", lastMessageDeleted);
      lastMessage.put("createdAt", lastMessageAt == null ? null : lastMessageAt.toString());
    }

    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("listingId", listingId);
    map.put("listing_id", listingId);
    map.put("buyerId", buyerId);
    map.put("buyer_id", buyerId);
    map.put("sellerId", sellerId);
    map.put("seller_id", sellerId);
    map.put("participant", participant);
    map.put("listing", listing);
    map.put("unreadCount", unreadCountFor(viewerUserId));
    map.put("lastMessageSeq", lastMessageSeq);
    map.put("lastMutationRev", lastMutationRev);
    map.put("lastMessageDeleted", lastMessageDeleted);
    map.put("clearedThroughSeq", clearedThroughSeq);
    map.put("archived", archived);
    map.put("archivedAt", archived && archivedAt != null ? archivedAt.toString() : null);
    map.put("myLastReadSeq", myLastReadSeq(viewerUserId));
    map.put("otherParticipantLastReadSeq", otherParticipantLastReadSeq(viewerUserId));
    map.put("lastMessage", lastMessage);
    map.put("lastMessagePreview", effectivePreview);
    map.put("lastMessageAt", lastMessageAt == null ? null : lastMessageAt.toString());
    map.put("lastActivityAt", lastActivityAt == null ? null : lastActivityAt.toString());
    map.put("canSendMessages", sendAllowed);
    map.put("sendDisabledReason", disabledReason);
    map.put("createdAt", createdAt == null ? null : createdAt.toString());
    map.put("updatedAt", updatedAt == null ? null : updatedAt.toString());
    return map;
  }

  private Map<String, Object> buildSafeListingCompanion(boolean viewerIsBuyer, boolean sendAllowed) {
    Map<String, Object> listing = new LinkedHashMap<>();
    listing.put("id", listingId);

    if (listingDeletedAt != null) {
      listing.put("title", listingRemovalReason != null ? "Removed Listing" : "Deleted Listing");
      listing.put("price", null);
      listing.put("origPrice", null);
      listing.put("condition", null);
      listing.put("category_id", null);
      listing.put("category", null);
      listing.put("subcategory_id", null);
      listing.put("subcategory", null);
      listing.put("meetupSpot", null);
      listing.put("image", null);
      listing.put("thumb", null);
      listing.put("status", "removed");
      listing.put("availability", "removed");
      listing.put("unavailable", true);
      listing.put("removed", true);
      listing.put("canViewDetails", false);
      listing.put("canSendMessages", false);
      return listing;
    }

    boolean isSold = "sold".equals(listingStatus);
    boolean isApproved = "approved".equals(listingStatus);
    boolean viewerCanAccessPrivate = !viewerIsBuyer;

    if (!isApproved && !isSold && !viewerCanAccessPrivate) {
      listing.put("title", "Unavailable Listing");
      listing.put("price", null);
      listing.put("origPrice", null);
      listing.put("condition", null);
      listing.put("category_id", null);
      listing.put("category", null);
      listing.put("subcategory_id", null);
      listing.put("subcategory", null);
      listing.put("meetupSpot", null);
      listing.put("image", null);
      listing.put("thumb", null);
      listing.put("status", "unavailable");
      listing.put("availability", "unavailable");
      listing.put("unavailable", true);
      listing.put("removed", false);
      listing.put("canViewDetails", false);
      listing.put("canSendMessages", false);
      return listing;
    }

    boolean photoAccessible = listingPrimaryPhotoId != null && (isApproved || viewerCanAccessPrivate);
    String imageUrl = photoAccessible
        ? "/api/listings/" + listingId + "/photos/" + listingPrimaryPhotoId
        : null;
    String thumbUrl = photoAccessible
        ? (listingPrimaryHasThumb ? imageUrl + "?variant=thumb" : imageUrl)
        : null;

    listing.put("title", listingTitle);
    listing.put("price", listingPrice);
    listing.put("origPrice", listingOriginalPrice);
    listing.put("condition", listingCondition);
    listing.put("category_id", listingCategoryId);
    listing.put("category", ListingCatalog.categoryNameOrDefault(listingCategoryId));
    listing.put("subcategory_id", listingSubcategoryId);
    listing.put("subcategory", ListingCatalog.subcategoryNameOrNull(listingCategoryId, listingSubcategoryId));
    listing.put("meetupSpot", listingMeetupSpot);
    listing.put("image", imageUrl);
    listing.put("thumb", thumbUrl);
    listing.put("status", listingStatus);
    listing.put("availability", isApproved ? "available" : (isSold ? "sold" : listingStatus));
    listing.put("unavailable", !isApproved && !isSold);
    listing.put("removed", false);
    listing.put("canViewDetails", isApproved || viewerCanAccessPrivate);
    listing.put("canSendMessages", sendAllowed);
    return listing;
  }
}
