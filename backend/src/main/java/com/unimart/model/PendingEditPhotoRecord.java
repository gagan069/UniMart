package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Proposed photo row belonging to an active or historical {@code listing_pending_edits} record.
 */
public record PendingEditPhotoRecord(
    long id,
    long pendingEditId,
    long listingId,
    Long sourcePhotoId,
    String storageKey,
    String thumbnailStorageKey,
    String mimeType,
    int fileSize,
    Integer width,
    Integer height,
    int displayOrder,
    Instant createdAt
) {
  public String privatePhotoUrl() {
    return "/api/listings/" + listingId + "/pending-edit/photos/" + id;
  }

  public String privateThumbnailUrl() {
    if (thumbnailStorageKey == null || thumbnailStorageKey.isBlank()) {
      return privatePhotoUrl();
    }
    return privatePhotoUrl() + "?variant=thumb";
  }

  public Map<String, Object> toMap() {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("sourcePhotoId", sourcePhotoId);
    map.put("url", privatePhotoUrl());
    map.put("thumbnailUrl", privateThumbnailUrl());
    map.put("mimeType", mimeType);
    map.put("fileSize", fileSize);
    map.put("width", width);
    map.put("height", height);
    map.put("displayOrder", displayOrder);
    return map;
  }
}
