package com.unimart.marketplace;

import com.unimart.config.MarketplaceSettings;
import com.unimart.http.ApiException;

import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import javax.imageio.stream.ImageInputStream;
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
import java.util.Collection;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

/**
 * Validated local filesystem product-photo and thumbnail storage.
 * Decodes bounded base64 payloads, inspects actual binary signatures/dimensions BEFORE pixel allocation,
 * writes CSPRNG-keyed files into isolated staging before atomic promotion, supports private pending
 * edit photo staging, and performs compensating deletion on failed operations or path traversal.
 */
public class PhotoStorageService {
  public static final int MAX_IMAGE_DIMENSION = 8000;
  public static final long MAX_DECODED_PIXELS = 25_000_000L;
  public static final int THUMBNAIL_MAX_DIMENSION = 600;
  public static final int MAX_WEBP_DIRECT_BYTES = 350_000;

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
  private final Path pendingDir;

  public PhotoStorageService(MarketplaceSettings settings) {
    this.settings = Objects.requireNonNull(settings, "MarketplaceSettings cannot be null");
    this.uploadRoot = settings.uploadDir().toAbsolutePath().normalize();
    this.stagingDir = uploadRoot.resolve("staging").normalize();
    this.listingsDir = uploadRoot.resolve("listings").normalize();
    this.thumbsDir = uploadRoot.resolve("thumbs").normalize();
    this.pendingDir = uploadRoot.resolve("pending").normalize();
  }

  public Path uploadRoot() {
    return uploadRoot;
  }

  public StagedPhotoBatch stagePhotos(List<PhotoUploadInput> inputs) throws IOException {
    return stagePhotos(inputs, false, null);
  }

  public StagedPhotoBatch stagePhotos(List<PhotoUploadInput> inputs, StageFailureHook failureHook) throws IOException {
    return stagePhotos(inputs, false, failureHook);
  }

  public StagedPhotoBatch stagePendingEditPhotos(List<PhotoUploadInput> inputs, StageFailureHook failureHook)
      throws IOException {
    return stagePhotos(inputs, true, failureHook);
  }

  public StagedPhotoBatch stagePhotos(
      List<PhotoUploadInput> inputs,
      boolean privatePendingArea,
      StageFailureHook failureHook
  ) throws IOException {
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
    String primaryPrefix = privatePendingArea ? "pending/" : "listings/";
    String thumbPrefix = privatePendingArea ? "pending/" : "thumbs/";
    Path primaryDir = privatePendingArea ? pendingDir : listingsDir;
    Path thumbTargetDir = privatePendingArea ? pendingDir : thumbsDir;

    try {
      for (int i = 0; i < validatedImages.size(); i++) {
        ValidatedImage img = validatedImages.get(i);
        String token = UUID.randomUUID().toString();
        String primaryFilename = token + "." + img.extension();
        Path stagedPrimary = stagingDir.resolve(primaryFilename).normalize();
        Path targetPrimary = primaryDir.resolve(primaryFilename).normalize();

        Files.write(stagedPrimary, img.bytes());
        createdFiles.add(stagedPrimary);

        Path stagedThumb = null;
        Path targetThumb = null;
        String thumbKey = null;
        if (img.thumbnailJpegBytes() != null && img.thumbnailJpegBytes().length > 0) {
          String thumbFilename = token + "-thumb.jpg";
          stagedThumb = stagingDir.resolve(thumbFilename).normalize();
          targetThumb = thumbTargetDir.resolve(thumbFilename).normalize();
          thumbKey = thumbPrefix + thumbFilename;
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
            primaryPrefix + primaryFilename,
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

  public record PromotedKeys(String storageKey, String thumbnailStorageKey, List<Path> createdFiles) {}

  public PromotedKeys promotePendingToLive(String pendingStorageKey, String pendingThumbKey, String mimeType)
      throws IOException {
    ensureDirectories();
    List<Path> created = new ArrayList<>();
    try {
      String token = UUID.randomUUID().toString();
      String ext = switch (mimeType == null ? "" : mimeType.toLowerCase(Locale.ROOT)) {
        case "image/png" -> "png";
        case "image/webp" -> "webp";
        default -> "jpg";
      };
      String livePrimaryName = token + "." + ext;
      Path srcPrimary = resolveSafeStoredPath(pendingStorageKey);
      Path dstPrimary = listingsDir.resolve(livePrimaryName).normalize();
      Files.copy(srcPrimary, dstPrimary, StandardCopyOption.REPLACE_EXISTING);
      created.add(dstPrimary);

      String liveThumbKey = null;
      if (pendingThumbKey != null && !pendingThumbKey.isBlank()) {
        String liveThumbName = token + "-thumb.jpg";
        Path srcThumb = resolveSafeStoredPath(pendingThumbKey);
        if (Files.isRegularFile(srcThumb)) {
          Path dstThumb = thumbsDir.resolve(liveThumbName).normalize();
          Files.copy(srcThumb, dstThumb, StandardCopyOption.REPLACE_EXISTING);
          created.add(dstThumb);
          liveThumbKey = "thumbs/" + liveThumbName;
        }
      }

      return new PromotedKeys("listings/" + livePrimaryName, liveThumbKey, created);
    } catch (IOException | RuntimeException ex) {
      cleanupPaths(created);
      throw ex;
    }
  }

  public void deleteUnreferencedKeysQuietly(Collection<String> storageKeys) {
    if (storageKeys == null || storageKeys.isEmpty()) {
      return;
    }
    for (String key : storageKeys) {
      if (key == null || key.isBlank()) continue;
      try {
        Path p = resolveSafeStoredPath(key);
        Files.deleteIfExists(p);
      } catch (ApiException | IOException ignored) {
        // Best-effort post-commit orphan cleanup
      }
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
    if (!storageKey.startsWith("listings/") && !storageKey.startsWith("thumbs/")
        && !storageKey.startsWith("pending/")) {
      throw ApiException.badRequest("INVALID_STORAGE_KEY", "Unsupported image storage prefix.");
    }
    Path resolved = uploadRoot.resolve(storageKey).toAbsolutePath().normalize();
    if (!resolved.startsWith(listingsDir) && !resolved.startsWith(thumbsDir)
        && !resolved.startsWith(pendingDir)) {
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
      if ("image/heic".equals(declaredMime) || "image/heif".equals(declaredMime)
          || "image/heic-sequence".equals(declaredMime) || "image/heif-sequence".equals(declaredMime)) {
        throw ApiException.badRequest("UNSUPPORTED_HEIC_FORMAT", HEIC_UNSUPPORTED_MESSAGE);
      }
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

    if (isHeicSignature(decoded)) {
      throw ApiException.badRequest("UNSUPPORTED_HEIC_FORMAT", HEIC_UNSUPPORTED_MESSAGE);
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
      if (decoded.length > MAX_WEBP_DIRECT_BYTES) {
        throw ApiException.payloadTooLarge(
            "Compact WebP uploads are capped at " + MAX_WEBP_DIRECT_BYTES
                + " bytes because server-side thumbnail transcoding supports JPEG and PNG."
        );
      }
      int[] dims = parseAndValidateWebpContainer(decoded);
      if (dims == null || dims[0] < 1 || dims[1] < 1
          || dims[0] > MAX_IMAGE_DIMENSION || dims[1] > MAX_IMAGE_DIMENSION
          || ((long) dims[0] * dims[1]) > MAX_DECODED_PIXELS) {
        throw ApiException.badRequest("INVALID_IMAGE", "Corrupt, truncated, or oversized WebP image.");
      }
      byte[] optionalThumb = tryGenerateThumbnailViaImageIo(decoded);
      return new ValidatedImage(decoded, "image/webp", "webp", dims[0], dims[1], optionalThumb);
    }

    BufferedImage image = decodeRasterImageSafely(decoded);
    String extension = "image/png".equals(detectedMime) ? "png" : "jpg";
    byte[] thumbBytes = renderJpegThumbnail(image);
    return new ValidatedImage(decoded, detectedMime, extension, image.getWidth(), image.getHeight(), thumbBytes);
  }

  private static BufferedImage decodeRasterImageSafely(byte[] decoded) {
    try (ImageInputStream iis = ImageIO.createImageInputStream(new ByteArrayInputStream(decoded))) {
      if (iis == null) {
        throw ApiException.badRequest("INVALID_IMAGE", "Unable to open image stream.");
      }
      Iterator<ImageReader> readers = ImageIO.getImageReaders(iis);
      if (!readers.hasNext()) {
        throw ApiException.badRequest("INVALID_IMAGE", "No supported raster decoder for uploaded image.");
      }
      ImageReader reader = readers.next();
      try {
        reader.setInput(iis, true, true);
        int width = reader.getWidth(0);
        int height = reader.getHeight(0);
        if (width < 1 || height < 1 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION
            || ((long) width * height) > MAX_DECODED_PIXELS) {
          throw ApiException.badRequest(
              "INVALID_IMAGE",
              "Image dimensions exceed safe limits (" + MAX_IMAGE_DIMENSION + "px / " + MAX_DECODED_PIXELS + " pixels max)."
          );
        }
        BufferedImage image = reader.read(0);
        if (image == null) {
          throw ApiException.badRequest("INVALID_IMAGE", "Image pixel stream is empty or corrupt.");
        }
        return image;
      } finally {
        reader.dispose();
      }
    } catch (ApiException ex) {
      throw ex;
    } catch (IOException | RuntimeException ex) {
      throw ApiException.badRequest("INVALID_IMAGE", "Failed to decode uploaded image safely.");
    }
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

  private static final String HEIC_UNSUPPORTED_MESSAGE =
      "This photo uses Apple's HEIC format. Please upload a JPEG or PNG image instead. "
          + "On an iPhone, you can use Settings → Camera → Formats → Most Compatible for future photos, "
          + "or convert this photo to JPEG before uploading.";

  static boolean isHeicSignature(byte[] bytes) {
    if (bytes == null || bytes.length < 12) {
      return false;
    }
    // ISO Base Media File Format: bytes 4..7 == 'ftyp', bytes 8..11 == major brand
    if (bytes[4] != 'f' || bytes[5] != 't' || bytes[6] != 'y' || bytes[7] != 'p') {
      return false;
    }
    String brand = new String(bytes, 8, 4, StandardCharsets.US_ASCII).toLowerCase(Locale.ROOT);
    return "heic".equals(brand) || "heix".equals(brand) || "hevc".equals(brand)
        || "hevx".equals(brand) || "mif1".equals(brand) || "msf1".equals(brand);
  }

  private static int[] parseAndValidateWebpContainer(byte[] data) {
    if (data.length < 25) return null;
    long declaredRiffSize = ((data[4] & 0xFFL))
        | ((data[5] & 0xFFL) << 8)
        | ((data[6] & 0xFFL) << 16)
        | ((data[7] & 0xFFL) << 24);
    if (declaredRiffSize + 8 != data.length) {
      return null;
    }

    int offset = 12;
    int[] dims = null;
    boolean hasBitstreamChunk = false;
    while (offset + 8 <= data.length) {
      String chunkId = new String(data, offset, 4, StandardCharsets.US_ASCII);
      long chunkSize = ((data[offset + 4] & 0xFFL))
          | ((data[offset + 5] & 0xFFL) << 8)
          | ((data[offset + 6] & 0xFFL) << 16)
          | ((data[offset + 7] & 0xFFL) << 24);
      long paddedSize = chunkSize + (chunkSize % 2);
      long payloadStart = offset + 8L;
      long nextOffset = payloadStart + paddedSize;
      if (chunkSize < 0 || nextOffset > data.length) {
        return null;
      }

      int p = (int) payloadStart;
      if ("VP8X".equals(chunkId)) {
        if (chunkSize < 10) return null;
        int w = ((data[p + 4] & 0xFF) | ((data[p + 5] & 0xFF) << 8) | ((data[p + 6] & 0xFF) << 16)) + 1;
        int h = ((data[p + 7] & 0xFF) | ((data[p + 8] & 0xFF) << 8) | ((data[p + 9] & 0xFF) << 16)) + 1;
        if (dims == null) dims = new int[]{w, h};
      } else if ("VP8 ".equals(chunkId)) {
        if (chunkSize < 10 || (data[p + 3] & 0xFF) != 0x9D || (data[p + 4] & 0xFF) != 0x01
            || (data[p + 5] & 0xFF) != 0x2A) {
          return null;
        }
        int w = ((data[p + 6] & 0xFF) | ((data[p + 7] & 0x3F) << 8));
        int h = ((data[p + 8] & 0xFF) | ((data[p + 9] & 0x3F) << 8));
        dims = new int[]{w, h};
        hasBitstreamChunk = true;
      } else if ("VP8L".equals(chunkId)) {
        if (chunkSize < 5 || (data[p] & 0xFF) != 0x2F) {
          return null;
        }
        int b0 = data[p + 1] & 0xFF;
        int b1 = data[p + 2] & 0xFF;
        int b2 = data[p + 3] & 0xFF;
        int b3 = data[p + 4] & 0xFF;
        int w = (b0 | ((b1 & 0x3F) << 8)) + 1;
        int h = (((b1 & 0xC0) >> 6) | (b2 << 2) | ((b3 & 0x0F) << 10)) + 1;
        dims = new int[]{w, h};
        hasBitstreamChunk = true;
      }

      offset = (int) nextOffset;
    }

    if (offset != data.length || !hasBitstreamChunk) {
      return null;
    }
    return dims;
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
    Files.createDirectories(pendingDir);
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
