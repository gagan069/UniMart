package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Authoritative persisted product photo metadata row from {@code listing_photos}.
 * Never includes local filesystem paths in API maps.
 */
public record ListingPhotoRecord(
    long id,
    long listingId,
    String storageKey,
    String thumbnailStorageKey,
    String mimeType,
    int fileSize,
    Integer width,
    Integer height,
    int displayOrder,
    Instant createdAt
) {
  public String publicPhotoUrl() {
    return "/api/listings/" + listingId + "/photos/" + id;
  }

  public String publicThumbnailUrl() {
    if (thumbnailStorageKey == null || thumbnailStorageKey.isBlank()) {
      return publicPhotoUrl();
    }
    return publicPhotoUrl() + "?variant=thumb";
  }

  public Map<String, Object> toPublicMap() {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("url", publicPhotoUrl());
    map.put("thumbnailUrl", publicThumbnailUrl());
    map.put("mimeType", mimeType);
    map.put("fileSize", fileSize);
    map.put("width", width);
    map.put("height", height);
    map.put("displayOrder", displayOrder);
    return map;
  }
}
