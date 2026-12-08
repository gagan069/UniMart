package com.unimart.marketplace;

import com.unimart.config.MarketplaceSettings;
import com.unimart.http.ApiException;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

/**
 * Validated local filesystem product-photo and thumbnail storage.
 * Decodes bounded base64 payloads, inspects actual binary signatures/image dimensions,
 * writes CSPRNG-keyed files into isolated staging before atomic promotion, and performs
 * compensating deletion on failed operations or path-traversal attempts.
 */
public class PhotoStorageService {
  public static final int MAX_IMAGE_DIMENSION = 8000;
  public static final int THUMBNAIL_MAX_DIMENSION = 600;

  @FunctionalInterface
  public interface StageFailureHook {
    void beforePromote(int index) throws IOException;
  }

  public record PhotoUploadInput(String data) {}

  public record ValidatedImage(
      byte[] bytes,
      String mimeType,
      String extension,
      int width,
      int height,
      byte[] thumbnailJpegBytes
  ) {}

  public record StagedPhoto(
      String storageKey,
      String thumbnailStorageKey,
      String mimeType,
      int fileSize,
      Integer width,
      Integer height,
      int displayOrder
  ) {}

  public static final class StagedPhotoBatch {
    private final List<StagedPhoto> photos;
    private final List<Path> trackedFiles;

    StagedPhotoBatch(List<StagedPhoto> photos, List<Path> trackedFiles) {
      this.photos = List.copyOf(photos);
      this.trackedFiles = new ArrayList<>(trackedFiles);
    }

    public List<StagedPhoto> photos() {
      return photos;
    }

    public int trackedFileCount() {
      return trackedFiles.size();
    }

    public void cleanupAll() {
      for (Path path : trackedFiles) {
        try {
          Files.deleteIfExists(path);
        } catch (IOException ex) {
          System.err.println("[UPLOAD] Failed compensating delete for " + path.getFileName());
        }
      }
    }
  }

  private final MarketplaceSettings settings;
  private final Path uploadRoot;
  private final Path stagingDir;
  private final Path listingsDir;
  private final Path thumbsDir;

  public PhotoStorageService(MarketplaceSettings settings) {
    this.settings = Objects.requireNonNull(settings, "MarketplaceSettings cannot be null");
    this.uploadRoot = settings.uploadDir().toAbsolutePath().normalize();
    this.stagingDir = uploadRoot.resolve("staging").normalize();
    this.listingsDir = uploadRoot.resolve("listings").normalize();
    this.thumbsDir = uploadRoot.resolve("thumbs").normalize();
  }

  public Path uploadRoot() {
    return uploadRoot;
  }

  public StagedPhotoBatch stagePhotos(List<PhotoUploadInput> inputs) throws IOException {
    return stagePhotos(inputs, null);
  }

  public StagedPhotoBatch stagePhotos(List<PhotoUploadInput> inputs, StageFailureHook failureHook) throws IOException {
    if (inputs == null || inputs.isEmpty()) {
      throw ApiException.badRequest("MISSING_PHOTOS", "At least 1 product photo is required.");
    }
    if (inputs.size() > settings.maxPhotosPerListing()) {
      throw ApiException.badRequest(
          "TOO_MANY_PHOTOS",
          "Maximum " + settings.maxPhotosPerListing() + " photos allowed per listing."
      );
    }

    ensureDirectories();

    List<ValidatedImage> validatedImages = new ArrayList<>(inputs.size());
    for (int i = 0; i < inputs.size(); i++) {
      PhotoUploadInput input = inputs.get(i);
      if (input == null || input.data() == null || input.data().isBlank()) {
        throw ApiException.badRequest("INVALID_IMAGE", "Photo #" + (i + 1) + " payload is empty.");
      }
      validatedImages.add(decodeAndValidateImage(input.data()));
    }

    List<Path> createdFiles = new ArrayList<>();
    List<StagedPhoto> stagedPhotos = new ArrayList<>(validatedImages.size());

    try {
      for (int i = 0; i < validatedImages.size(); i++) {
        ValidatedImage img = validatedImages.get(i);
        String token = UUID.randomUUID().toString();
        String primaryFilename = token + "." + img.extension();
        Path stagedPrimary = stagingDir.resolve(primaryFilename).normalize();
        Path targetPrimary = listingsDir.resolve(primaryFilename).normalize();

        Files.write(stagedPrimary, img.bytes());
        createdFiles.add(stagedPrimary);

        Path stagedThumb = null;
        Path targetThumb = null;
        String thumbKey = null;
        if (img.thumbnailJpegBytes() != null && img.thumbnailJpegBytes().length > 0) {
          String thumbFilename = token + "-thumb.jpg";
          stagedThumb = stagingDir.resolve(thumbFilename).normalize();
          targetThumb = thumbsDir.resolve(thumbFilename).normalize();
          thumbKey = "thumbs/" + thumbFilename;
          Files.write(stagedThumb, img.thumbnailJpegBytes());
          createdFiles.add(stagedThumb);
        }

        if (failureHook != null) {
          failureHook.beforePromote(i);
        }

        Files.move(stagedPrimary, targetPrimary, StandardCopyOption.REPLACE_EXISTING);
        createdFiles.add(targetPrimary);

        if (stagedThumb != null && targetThumb != null) {
          Files.move(stagedThumb, targetThumb, StandardCopyOption.REPLACE_EXISTING);
          createdFiles.add(targetThumb);
        }

        stagedPhotos.add(new StagedPhoto(
            "listings/" + primaryFilename,
            thumbKey,
            img.mimeType(),
            img.bytes().length,
            img.width(),
            img.height(),
            i
        ));
      }
      return new StagedPhotoBatch(stagedPhotos, createdFiles);
    } catch (ApiException ex) {
      cleanupPaths(createdFiles);
      throw ex;
    } catch (IOException | RuntimeException ex) {
      cleanupPaths(createdFiles);
      throw ex;
    }
  }

  public Path resolveSafeStoredPath(String storageKey) {
    if (storageKey == null || storageKey.isBlank()) {
      throw ApiException.badRequest("INVALID_STORAGE_KEY", "Missing image storage key.");
    }
    if (storageKey.contains("\0") || storageKey.contains("\\") || storageKey.contains("..")
        || storageKey.startsWith("/") || storageKey.contains(":")) {
      throw ApiException.badRequest("INVALID_STORAGE_KEY", "Invalid image storage key.");
    }
    if (!storageKey.startsWith("listings/") && !storageKey.startsWith("thumbs/")) {
      throw ApiException.badRequest("INVALID_STORAGE_KEY", "Unsupported image storage prefix.");
    }
    Path resolved = uploadRoot.resolve(storageKey).toAbsolutePath().normalize();
    if (!resolved.startsWith(listingsDir) && !resolved.startsWith(thumbsDir)) {
      throw ApiException.badRequest("INVALID_STORAGE_KEY", "Storage key escapes allowed upload root.");
    }
    return resolved;
  }

  public ValidatedImage decodeAndValidateImage(String rawPayload) {
    String base64Part = rawPayload.trim();
    String declaredMime = null;
    if (base64Part.startsWith("data:")) {
      int commaIdx = base64Part.indexOf(',');
      if (commaIdx <= 0) {
        throw ApiException.badRequest("INVALID_IMAGE", "Malformed data URI image payload.");
      }
      String header = base64Part.substring(5, commaIdx).toLowerCase(Locale.ROOT);
      if (!header.endsWith(";base64")) {
        throw ApiException.badRequest("INVALID_IMAGE", "Only base64-encoded image uploads are supported.");
      }
      declaredMime = header.substring(0, header.length() - ";base64".length()).trim();
      if ("image/svg+xml".equals(declaredMime) || "text/html".equals(declaredMime)) {
        throw ApiException.badRequest("UNSUPPORTED_IMAGE_FORMAT", "SVG and HTML files are not permitted as product photos.");
      }
      base64Part = base64Part.substring(commaIdx + 1).trim();
    }

    int maxEncodedChars = ((settings.maxPhotoBytes() + 2) / 3) * 4 + 64;
    if (base64Part.isEmpty()) {
      throw ApiException.badRequest("INVALID_IMAGE", "Image payload is empty.");
    }
    if (base64Part.length() > maxEncodedChars) {
      throw ApiException.payloadTooLarge("Decoded image exceeds maximum allowed size of " + settings.maxPhotoBytes() + " bytes.");
    }

    byte[] decoded;
    try {
      decoded = Base64.getDecoder().decode(base64Part);
    } catch (IllegalArgumentException ex) {
      throw ApiException.badRequest("INVALID_IMAGE", "Image payload is not valid base64 data.");
    }

    if (decoded.length == 0) {
      throw ApiException.badRequest("INVALID_IMAGE", "Decoded image is empty.");
    }
    if (decoded.length > settings.maxPhotoBytes()) {
      throw ApiException.payloadTooLarge("Image exceeds maximum allowed size of " + settings.maxPhotoBytes() + " bytes.");
    }

    String detectedMime = detectMimeFromSignature(decoded);
    if (detectedMime == null) {
      throw ApiException.badRequest("UNSUPPORTED_IMAGE_FORMAT", "Unsupported or corrupt image signature. Upload JPG, PNG, or WebP.");
    }
    if (declaredMime != null && !declaredMime.isEmpty()) {
      String normalizedDeclared = "image/jpg".equals(declaredMime) ? "image/jpeg" : declaredMime;
      if (!detectedMime.equals(normalizedDeclared)) {
        throw ApiException.badRequest("INVALID_IMAGE", "Image content does not match declared MIME type.");
      }
    }

    if ("image/webp".equals(detectedMime)) {
      int[] dims = parseWebpDimensions(decoded);
      if (dims == null || dims[0] < 1 || dims[1] < 1
          || dims[0] > MAX_IMAGE_DIMENSION || dims[1] > MAX_IMAGE_DIMENSION) {
        throw ApiException.badRequest("INVALID_IMAGE", "Corrupt or oversized WebP image.");
      }
      byte[] optionalThumb = tryGenerateThumbnailViaImageIo(decoded);
      return new ValidatedImage(decoded, "image/webp", "webp", dims[0], dims[1], optionalThumb);
    }

    BufferedImage image;
    try {
      image = ImageIO.read(new ByteArrayInputStream(decoded));
    } catch (IOException ex) {
      throw ApiException.badRequest("INVALID_IMAGE", "Failed to decode uploaded image.");
    }
    if (image == null || image.getWidth() < 1 || image.getHeight() < 1
        || image.getWidth() > MAX_IMAGE_DIMENSION || image.getHeight() > MAX_IMAGE_DIMENSION) {
      throw ApiException.badRequest("INVALID_IMAGE", "Image could not be decoded or exceeds safe dimensions.");
    }

    String extension = "image/png".equals(detectedMime) ? "png" : "jpg";
    byte[] thumbBytes = renderJpegThumbnail(image);
    return new ValidatedImage(decoded, detectedMime, extension, image.getWidth(), image.getHeight(), thumbBytes);
  }

  static String detectMimeFromSignature(byte[] bytes) {
    if (bytes == null || bytes.length < 12) {
      return null;
    }
    // Reject text-based XML / SVG / HTML disguised as images
    String asciiPrefix = new String(bytes, 0, Math.min(bytes.length, 64), StandardCharsets.US_ASCII)
        .trim().toLowerCase(Locale.ROOT);
    if (asciiPrefix.startsWith("<svg") || asciiPrefix.startsWith("<?xml")
        || asciiPrefix.startsWith("<html") || asciiPrefix.startsWith("<!doctype")) {
      return null;
    }
    // JPEG: FF D8 FF
    if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) {
      return "image/jpeg";
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if ((bytes[0] & 0xFF) == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47
        && bytes[4] == 0x0D && bytes[5] == 0x0A && bytes[6] == 0x1A && bytes[7] == 0x0A) {
      return "image/png";
    }
    // WEBP: RIFF....WEBP
    if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
        && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') {
      return "image/webp";
    }
    return null;
  }

  private static int[] parseWebpDimensions(byte[] data) {
    if (data.length < 25) return null;
    String chunkId = new String(data, 12, 4, StandardCharsets.US_ASCII);
    if ("VP8X".equals(chunkId) && data.length >= 30) {
      int widthMinus1 = (data[24] & 0xFF) | ((data[25] & 0xFF) << 8) | ((data[26] & 0xFF) << 16);
      int heightMinus1 = (data[27] & 0xFF) | ((data[28] & 0xFF) << 8) | ((data[29] & 0xFF) << 16);
      return new int[]{widthMinus1 + 1, heightMinus1 + 1};
    }
    if ("VP8 ".equals(chunkId) && data.length >= 30) {
      if ((data[23] & 0xFF) != 0x9D || (data[24] & 0xFF) != 0x01 || (data[25] & 0xFF) != 0x2A) {
        return null;
      }
      int width = ((data[26] & 0xFF) | ((data[27] & 0x3F) << 8));
      int height = ((data[28] & 0xFF) | ((data[29] & 0x3F) << 8));
      return new int[]{width, height};
    }
    if ("VP8L".equals(chunkId) && data.length >= 25) {
      if ((data[20] & 0xFF) != 0x2F) {
        return null;
      }
      int b0 = data[21] & 0xFF;
      int b1 = data[22] & 0xFF;
      int b2 = data[23] & 0xFF;
      int b3 = data[24] & 0xFF;
      int width = (b0 | ((b1 & 0x3F) << 8)) + 1;
      int height = (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)) + 1;
      return new int[]{width, height};
    }
    return null;
  }

  private static byte[] tryGenerateThumbnailViaImageIo(byte[] decoded) {
    try {
      BufferedImage img = ImageIO.read(new ByteArrayInputStream(decoded));
      if (img == null || img.getWidth() < 1 || img.getHeight() < 1) {
        return null;
      }
      return renderJpegThumbnail(img);
    } catch (IOException ex) {
      return null;
    }
  }

  private static byte[] renderJpegThumbnail(BufferedImage source) {
    int srcW = source.getWidth();
    int srcH = source.getHeight();
    int targetW = srcW;
    int targetH = srcH;
    if (srcW > THUMBNAIL_MAX_DIMENSION || srcH > THUMBNAIL_MAX_DIMENSION) {
      if (srcW >= srcH) {
        targetW = THUMBNAIL_MAX_DIMENSION;
        targetH = Math.max(1, (int) Math.round((double) srcH * THUMBNAIL_MAX_DIMENSION / srcW));
      } else {
        targetH = THUMBNAIL_MAX_DIMENSION;
        targetW = Math.max(1, (int) Math.round((double) srcW * THUMBNAIL_MAX_DIMENSION / srcH));
      }
    }

    BufferedImage canvas = new BufferedImage(targetW, targetH, BufferedImage.TYPE_INT_RGB);
    Graphics2D g = canvas.createGraphics();
    try {
      g.setColor(Color.WHITE);
      g.fillRect(0, 0, targetW, targetH);
      g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
      g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
      g.drawImage(source, 0, 0, targetW, targetH, null);
    } finally {
      g.dispose();
    }

    try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      boolean written = ImageIO.write(canvas, "jpg", out);
      return written ? out.toByteArray() : null;
    } catch (IOException ex) {
      return null;
    }
  }

  private void ensureDirectories() throws IOException {
    Files.createDirectories(stagingDir);
    Files.createDirectories(listingsDir);
    Files.createDirectories(thumbsDir);
  }

  private static void cleanupPaths(List<Path> paths) {
    for (Path path : paths) {
      try {
        Files.deleteIfExists(path);
      } catch (IOException ignored) {
        // Best-effort compensating file cleanup
      }
    }
  }
}
