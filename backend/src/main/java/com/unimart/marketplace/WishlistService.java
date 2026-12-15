package com.unimart.marketplace;

import com.unimart.dao.ListingDao;
import com.unimart.dao.WishlistDao;
import com.unimart.dao.WishlistDao.WishlistRow;
import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Authenticated persistent wishlist service enforcing viewability boundaries so saved private,
 * rejected, or soft-deleted listings never leak details to unauthorized users.
 */
public class WishlistService {

  public record WishlistSnapshot(List<Map<String, Object>> items, List<Long> listingIds) {}

  private final WishlistDao wishlistDao;
  private final ListingDao listingDao;

  public WishlistService(WishlistDao wishlistDao, ListingDao listingDao) {
    this.wishlistDao = Objects.requireNonNull(wishlistDao);
    this.listingDao = Objects.requireNonNull(listingDao);
  }

  public WishlistSnapshot getWishlist(AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      List<WishlistRow> rows = wishlistDao.findByUserId(actor.id());
      List<Map<String, Object>> items = new ArrayList<>(rows.size());
      List<Long> listingIds = new ArrayList<>(rows.size());

      for (WishlistRow row : rows) {
        listingIds.add(row.listingId());
        ListingRecord listing = row.listing();
        if (isViewableByActor(listing, actor)) {
          boolean includePrivate = actor.isAdmin() || listing.sellerId() == actor.id();
          Map<String, Object> entry = new LinkedHashMap<>(listing.toResponseMap(includePrivate));
          entry.put("unavailable", false);
          entry.put("savedAt", row.savedAt() == null ? null : row.savedAt().toString());
          entry.put("savedPrice", row.savedPrice());
          BigDecimal refPrice = row.savedPrice() != null ? row.savedPrice() : listing.previousPublicPrice();
          if (refPrice != null && listing.price() != null && listing.price().compareTo(refPrice) < 0) {
            BigDecimal dropAmount = refPrice.subtract(listing.price());
            int dropPercent = refPrice.compareTo(BigDecimal.ZERO) > 0
                ? dropAmount.multiply(BigDecimal.valueOf(100)).divide(refPrice, 0, RoundingMode.HALF_UP).intValue()
                : 0;
            Map<String, Object> drop = new LinkedHashMap<>();
            drop.put("previousPrice", refPrice);
            drop.put("currentPrice", listing.price());
            drop.put("dropAmount", dropAmount);
            drop.put("dropPercent", dropPercent);
            drop.put("droppedAt", listing.priceDroppedAt() == null ? null : listing.priceDroppedAt().toString());
            entry.put("priceDrop", drop);
          } else {
            entry.put("priceDrop", null);
          }
          items.add(entry);
        } else {
          Map<String, Object> stub = new LinkedHashMap<>();
          stub.put("id", row.listingId());
          stub.put("listingId", row.listingId());
          stub.put("unavailable", true);
          stub.put("status", "unavailable");
          stub.put("savedAt", row.savedAt() == null ? null : row.savedAt().toString());
          items.add(stub);
        }
      }
      return new WishlistSnapshot(items, listingIds);
    } catch (SQLException ex) {
      System.err.println("[WISHLIST] Query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Saved items are temporarily unavailable.");
    }
  }

  public Map<String, Object> saveListing(long listingId, AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      ListingRecord listing = listingDao.findById(listingId).orElse(null);
      if (!isViewableByActor(listing, actor)) {
        throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found or unavailable.");
      }
      wishlistDao.addSavedItem(actor.id(), listingId);
      boolean includePrivate = actor.isAdmin() || listing.sellerId() == actor.id();
      Map<String, Object> result = new LinkedHashMap<>();
      result.put("listingId", listingId);
      result.put("saved", true);
      result.put("listing", listing.toResponseMap(includePrivate));
      return result;
    } catch (SQLException ex) {
      System.err.println("[WISHLIST] Save failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to save item right now.");
    }
  }

  public Map<String, Object> removeListing(long listingId, AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      wishlistDao.removeSavedItem(actor.id(), listingId);
      Map<String, Object> result = new LinkedHashMap<>();
      result.put("listingId", listingId);
      result.put("saved", false);
      return result;
    } catch (SQLException ex) {
      System.err.println("[WISHLIST] Remove failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to remove saved item right now.");
    }
  }

  private static boolean isViewableByActor(ListingRecord listing, AuthUser actor) {
    if (listing == null || listing.deletedAt() != null) {
      return false;
    }
    String status = listing.status();
    if ("approved".equals(status) || "sold".equals(status)) {
      return true;
    }
    return actor != null && (actor.isAdmin() || listing.sellerId() == actor.id());
  }
}
