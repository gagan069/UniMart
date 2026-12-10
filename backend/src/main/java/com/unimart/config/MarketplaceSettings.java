package com.unimart.config;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Objects;

/**
 * Validated marketplace storage and payload size configuration loaded from process environment
 * or gitignored backend/.env.
 */
public record MarketplaceSettings(
    Path uploadDir,
    int maxPhotosPerListing,
    int maxPhotoBytes,
    int maxListingBodyBytes
) {
  public static final int DEFAULT_MAX_PHOTOS_PER_LISTING = 4;
  public static final int DEFAULT_MAX_PHOTO_BYTES = 1_500_000;
  // 4 photos * 1.5 MB * 4/3 Base64 overhead (~8.0 MB) + data-URI prefixes + JSON metadata headroom
  public static final int DEFAULT_MAX_LISTING_BODY_BYTES = 10 * 1024 * 1024;

  public MarketplaceSettings {
    uploadDir = Objects.requireNonNull(uploadDir, "UPLOAD_DIR cannot be null")
        .toAbsolutePath()
        .normalize();
    if (maxPhotosPerListing < 1 || maxPhotosPerListing > 10) {
      throw new IllegalArgumentException("maxPhotosPerListing must be between 1 and 10.");
    }
    if (maxPhotoBytes < 1024 || maxPhotoBytes > 10 * 1024 * 1024) {
      throw new IllegalArgumentException("maxPhotoBytes must be between 1 KB and 10 MB.");
    }
    int minimumCoherentBodyBytes = (maxPhotosPerListing * (((maxPhotoBytes + 2) / 3) * 4 + 128)) + 65_536;
    if (maxListingBodyBytes < minimumCoherentBodyBytes || maxListingBodyBytes > 32 * 1024 * 1024) {
      throw new IllegalArgumentException(
          "maxListingBodyBytes must accommodate " + maxPhotosPerListing
              + " Base64-encoded photos (minimum " + minimumCoherentBodyBytes + " bytes)."
      );
    }
  }

  public static MarketplaceSettings load() {
    Path envFile = AppConfig.resolveDefaultEnvFilePath();
    return load(System.getenv(), envFile);
  }

  public static MarketplaceSettings load(Map<String, String> processEnv, Path dotEnvPath) {
    Map<String, String> merged = AppConfig.loadMergedEnv(processEnv, dotEnvPath);
    String rawUploadDir = merged.get("UPLOAD_DIR");
    Path resolvedUploadDir = (rawUploadDir == null || rawUploadDir.isBlank())
        ? defaultUploadDir()
        : Path.of(rawUploadDir.trim());
    return new MarketplaceSettings(
        resolvedUploadDir,
        DEFAULT_MAX_PHOTOS_PER_LISTING,
        DEFAULT_MAX_PHOTO_BYTES,
        DEFAULT_MAX_LISTING_BODY_BYTES
    );
  }

  public static MarketplaceSettings withUploadDir(Path uploadDir) {
    return new MarketplaceSettings(
        uploadDir,
        DEFAULT_MAX_PHOTOS_PER_LISTING,
        DEFAULT_MAX_PHOTO_BYTES,
        DEFAULT_MAX_LISTING_BODY_BYTES
    );
  }

  private static Path defaultUploadDir() {
    if (Files.isRegularFile(Path.of("pom.xml"))) {
      return Path.of("uploads");
    }
    return Path.of("backend", "uploads");
  }
}
