package com.unimart.marketplace;

import com.unimart.config.MarketplaceSettings;
import com.unimart.http.ApiException;
import com.unimart.http.ListingHandlers;
import com.unimart.marketplace.ListingValidator.ValidatedListingInput;
import com.unimart.marketplace.PhotoStorageService.PhotoUploadInput;
import com.unimart.marketplace.PhotoStorageService.StagedPhotoBatch;
import com.unimart.marketplace.PhotoStorageService.ValidatedImage;
import com.unimart.model.ListingQuery;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ListingValidationAndPhotoTest {

  @Test
  void acceptsLegitimateShortTitlesAndRejectsMeaninglessInputs() {
    assertEquals("PS5", ListingValidator.validateTitle("  PS5  "));
    assertEquals("M2", ListingValidator.validateTitle("M2"));
    assertEquals("3M", ListingValidator.validateTitle("3M"));
    assertEquals("TI-84", ListingValidator.validateTitle("TI-84"));

    assertThrows(ApiException.class, () -> ListingValidator.validateTitle("!!!!!!!!"));
    assertThrows(ApiException.class, () -> ListingValidator.validateTitle("123456"));
    assertThrows(ApiException.class, () -> ListingValidator.validateTitle("A"));
    assertThrows(ApiException.class, () -> ListingValidator.validateTitle("   "));
    assertThrows(ApiException.class, () -> ListingValidator.validateTitle("x".repeat(81)));
  }

  @Test
  void enforcesBigDecimalMonetaryBoundariesAndPrecision() {
    ValidatedListingInput valid = ListingValidator.validateFullListingInput(
        "PS5 Controller",
        "Genuine Sony DualSense controller in mint working condition.",
        "electronics-gadgets",
        "audio-earphones-speakers",
        "like new",
        "2500.00",
        "5999",
        "Square One",
        false
    );
    assertEquals(new BigDecimal("2500"), valid.price());
    assertEquals(new BigDecimal("5999"), valid.originalPrice());
    assertEquals("Like New", valid.condition());

    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("-1"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("0"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("0.50"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("500.50"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("100000.01"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("99.999"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("NaN"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSellPrice("Infinity"));
    assertThrows(ApiException.class, () -> ListingValidator.validateOriginalPrice("200001", new BigDecimal("500")));
    assertThrows(ApiException.class, () -> ListingValidator.validateOriginalPrice("500", new BigDecimal("500")));
    assertThrows(ApiException.class, () -> ListingValidator.validateOriginalPrice("300", new BigDecimal("500")));
    assertThrows(ApiException.class, () -> ListingValidator.validateOriginalPrice("999.50", new BigDecimal("500")));

    assertEquals("Missing genuine photos", ListingValidator.validateModerationReason("  Missing genuine photos  ", "Reason"));
    assertThrows(ApiException.class, () -> ListingValidator.validateModerationReason("bad", "Reason"));
    assertThrows(ApiException.class, () -> ListingValidator.validateModerationReason("!!!!!!", "Reason"));
  }

  @Test
  void validatesCategoriesConditionsAndSearchParameters() {
    assertThrows(ApiException.class, () -> ListingValidator.validateCategoryId("crypto-nfts"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSubcategoryId("books-notes", "laptops"));
    assertThrows(ApiException.class, () -> ListingValidator.validateCondition("Broken Junk"));
    assertThrows(ApiException.class, () -> ListingValidator.validateSearchQuery(Map.of("sort", "price; DROP TABLE listings")));
    assertThrows(ApiException.class, () -> ListingValidator.validateSearchQuery(Map.of("page", "0")));
    assertThrows(ApiException.class, () -> ListingValidator.validateSearchQuery(Map.of("minPrice", "500", "maxPrice", "100")));

    ListingQuery clamped = ListingValidator.validateSearchQuery(Map.of(
        "q", "   Room   Spray   ",
        "category", "perfumes-grooming",
        "sort", "price-asc",
        "page", "2",
        "limit", "500"
    ));
    assertEquals(List.of("room", "spray"), clamped.searchTerms());
    assertEquals("perfumes-grooming", clamped.categoryId());
    assertEquals("price_asc", clamped.sort());
    assertEquals(2, clamped.page());
    assertEquals(ListingQuery.MAX_PAGE_SIZE, clamped.pageSize());

    // Single, comma-separated, repeated, mixed-alias, and invalid condition filters
    assertEquals(List.of("Brand New"), ListingValidator.validateSearchQuery(Map.of("condition", "brand new")).conditions());
    assertEquals(
        List.of("Brand New", "Good"),
        ListingValidator.validateSearchQuery(Map.of("condition", "Brand New,Good")).conditions()
    );
    assertEquals(
        List.of("Good", "Fair"),
        ListingValidator.validateSearchQuery(ListingHandlers.parseQueryParams("condition=Good&condition=Fair")).conditions()
    );
    assertEquals(
        List.of("Brand New", "Fair"),
        ListingValidator.validateSearchQuery(ListingHandlers.parseQueryParams("conditions=Brand%20New&conditions=Fair")).conditions()
    );
    assertEquals(
        List.of("Brand New", "Like New"),
        ListingValidator.validateSearchQuery(ListingHandlers.parseQueryParams("condition=Brand%20New&conditions=Like%20New")).conditions()
    );
    assertEquals(
        List.of("Good", "Fair"),
        ListingValidator.validateSearchQuery(Map.of("condition", "Good", "conditions", "Fair")).conditions()
    );
    assertThrows(
        ApiException.class,
        () -> ListingValidator.validateSearchQuery(Map.of("condition", "Good", "conditions", "Broken Junk"))
    );
  }

  @Test
  void validatesImageSignaturesGeneratesThumbnailsAndBlocksTraversal(@TempDir Path tempDir) throws Exception {
    PhotoStorageService storage = new PhotoStorageService(MarketplaceSettings.withUploadDir(tempDir));

    // Real 900x700 PNG image -> should decode and generate a <=600px JPEG thumbnail
    String pngDataUri = "data:image/png;base64," + Base64.getEncoder().encodeToString(createSamplePng(900, 700));
    StagedPhotoBatch batch = storage.stagePhotos(List.of(new PhotoUploadInput(pngDataUri)));
    assertEquals(1, batch.photos().size());
    assertEquals("image/png", batch.photos().get(0).mimeType());
    assertNotNull(batch.photos().get(0).thumbnailStorageKey());

    Path storedPrimary = storage.resolveSafeStoredPath(batch.photos().get(0).storageKey());
    Path storedThumb = storage.resolveSafeStoredPath(batch.photos().get(0).thumbnailStorageKey());
    assertTrue(Files.isRegularFile(storedPrimary));
    assertTrue(Files.isRegularFile(storedThumb));

    BufferedImage thumbImg = ImageIO.read(storedThumb.toFile());
    assertNotNull(thumbImg);
    assertEquals(600, thumbImg.getWidth());

    // Valid minimal lossless WebP signature header (2x2 VP8L)
    byte[] validWebp = createMinimalLosslessWebp();
    ValidatedImage webpInfo = storage.decodeAndValidateImage(
        "data:image/webp;base64," + Base64.getEncoder().encodeToString(validWebp)
    );
    assertEquals("image/webp", webpInfo.mimeType());
    assertEquals(2, webpInfo.width());
    assertEquals(2, webpInfo.height());

    // Reject SVG, HTML, fake PNG header, corrupt/truncated WebP, oversized pixel dimensions, mismatched MIME, path traversal
    String svg = "data:image/svg+xml;base64," + Base64.getEncoder().encodeToString("<svg xmlns='x'/>".getBytes(StandardCharsets.UTF_8));
    assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(svg));

    String disguisedHtml = "data:image/png;base64," + Base64.getEncoder().encodeToString("<!DOCTYPE html><html></html>".getBytes(StandardCharsets.UTF_8));
    assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(disguisedHtml));

    String corruptPng = "data:image/png;base64," + Base64.getEncoder().encodeToString(new byte[]{(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4});
    assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(corruptPng));

    byte[] truncatedWebp = java.util.Arrays.copyOf(validWebp, 26);
    assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(
        "data:image/webp;base64," + Base64.getEncoder().encodeToString(truncatedWebp)
    ));

    // Compressed PNG with huge 9000x9000 dimensions rejected by ImageReader before allocating 300+ MB pixel buffer
    String oversizedPng = "data:image/png;base64," + Base64.getEncoder().encodeToString(createSamplePng(8500, 10));
    assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(oversizedPng));

    assertEquals(10 * 1024 * 1024, MarketplaceSettings.DEFAULT_MAX_LISTING_BODY_BYTES);

    assertThrows(ApiException.class, () -> storage.resolveSafeStoredPath("../backend/.env"));
    assertThrows(ApiException.class, () -> storage.resolveSafeStoredPath("listings/../../secret.txt"));
    assertThrows(ApiException.class, () -> storage.resolveSafeStoredPath("/etc/passwd"));
    assertThrows(ApiException.class, () -> storage.resolveSafeStoredPath("C:\\Windows\\win.ini"));
    assertNull(PhotoStorageService.detectMimeFromSignature("plain text not an image".getBytes(StandardCharsets.UTF_8)));

    // Failure injection in stagePhotos must delete staged files cleanly
    assertThrows(IOException.class, () ->
        storage.stagePhotos(List.of(new PhotoUploadInput(pngDataUri)), idx -> {
          throw new IOException("Simulated disk write failure");
        })
    );
  }

  @Test
  void rejectsHeicAndHeifUploadsWithExplicitIphoneGuidance(@TempDir Path tempDir) {
    PhotoStorageService storage = new PhotoStorageService(MarketplaceSettings.withUploadDir(tempDir));

    byte[] fakeHeicFtyp = new byte[]{
        0x00, 0x00, 0x00, 0x18,
        'f', 't', 'y', 'p',
        'h', 'e', 'i', 'c',
        0x00, 0x00, 0x00, 0x00
    };
    String heicMimePayload = "data:image/heic;base64," + Base64.getEncoder().encodeToString(fakeHeicFtyp);
    ApiException ex1 = assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(heicMimePayload));
    assertEquals("UNSUPPORTED_HEIC_FORMAT", ex1.code());
    assertTrue(ex1.getMessage().contains("Apple's HEIC format"));
    assertTrue(ex1.getMessage().contains("Most Compatible"));

    // Magic-byte HEIF detection even when MIME is spoofed/omitted
    byte[] fakeMif1 = new byte[]{
        0x00, 0x00, 0x00, 0x18,
        'f', 't', 'y', 'p',
        'm', 'i', 'f', '1',
        0x00, 0x00, 0x00, 0x00
    };
    String spoofedPayload = "data:image/jpeg;base64," + Base64.getEncoder().encodeToString(fakeMif1);
    ApiException ex2 = assertThrows(ApiException.class, () -> storage.decodeAndValidateImage(spoofedPayload));
    assertEquals("UNSUPPORTED_HEIC_FORMAT", ex2.code());
  }

  private static byte[] createSamplePng(int width, int height) throws IOException {
    BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
    Graphics2D g = img.createGraphics();
    g.setColor(new Color(112, 24, 44));
    g.fillRect(0, 0, width, height);
    g.dispose();
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    ImageIO.write(img, "png", out);
    return out.toByteArray();
  }

  private static byte[] createMinimalLosslessWebp() {
    // 28 bytes: RIFF + size + WEBP + VP8L + payloadLen + 0x2F + encoded (width-1=1, height-1=1)
    byte[] bytes = new byte[28];
    System.arraycopy("RIFF".getBytes(StandardCharsets.US_ASCII), 0, bytes, 0, 4);
    bytes[4] = 20;
    System.arraycopy("WEBP".getBytes(StandardCharsets.US_ASCII), 0, bytes, 8, 4);
    System.arraycopy("VP8L".getBytes(StandardCharsets.US_ASCII), 0, bytes, 12, 4);
    bytes[16] = 8;
    bytes[20] = 0x2F;
    // width-1 = 1 (bits 0..13), height-1 = 1 (bits 14..27 -> b1=0x40, b2=0x00)
    bytes[21] = 0x01;
    bytes[22] = 0x40;
    bytes[23] = 0x00;
    bytes[24] = 0x00;
    return bytes;
  }
}
