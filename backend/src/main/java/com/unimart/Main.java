package com.unimart;

import com.sun.net.httpserver.HttpServer;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.AuthService;
import com.unimart.auth.EmailSender;
import com.unimart.auth.GoogleTokenVerifier;
import com.unimart.auth.PasswordHasher;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AppConfig;
import com.unimart.config.AuthSettings;
import com.unimart.config.MarketplaceSettings;
import com.unimart.dao.ChallengeDao;
import com.unimart.dao.ConversationDao;
import com.unimart.dao.ListingDao;
import com.unimart.dao.MessageDao;
import com.unimart.dao.ModerationDao;
import com.unimart.dao.NotificationDao;
import com.unimart.dao.SessionDao;
import com.unimart.dao.TrustDao;
import com.unimart.dao.UserDao;
import com.unimart.dao.WishlistDao;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.http.AdminModerationHandlers;
import com.unimart.http.ApiRouter;
import com.unimart.http.AuthHandlers;
import com.unimart.http.HealthHandlers;
import com.unimart.http.ListingHandlers;
import com.unimart.http.MessagingHandlers;
import com.unimart.http.NotificationHandlers;
import com.unimart.http.TrustHandlers;
import com.unimart.http.WishlistHandlers;
import com.unimart.marketplace.ListingService;
import com.unimart.marketplace.ModerationService;
import com.unimart.marketplace.NotificationService;
import com.unimart.marketplace.PhotoStorageService;
import com.unimart.marketplace.WishlistService;
import com.unimart.messaging.MessagingService;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.time.Clock;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/**
 * Application entry point for the UniMart Java HTTP backend.
 */
public final class Main {
  static final int SERVER_CORE_THREADS = 4;
  static final int SERVER_MAX_THREADS = 16;
  static final int SERVER_QUEUE_CAPACITY = 128;

  private Main() {}

  public static ThreadPoolExecutor createBoundedExecutor() {
    return new ThreadPoolExecutor(
        SERVER_CORE_THREADS,
        SERVER_MAX_THREADS,
        60L,
        TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(SERVER_QUEUE_CAPACITY),
        new ThreadPoolExecutor.AbortPolicy()
    );
  }

  public static HttpServer startServer(
      AppConfig config,
      Supplier<DatabaseReadiness> readinessSupplier,
      ExecutorService executor
  ) throws IOException {
    return startServer(config.appHost(), config.appPort(), readinessSupplier, executor);
  }

  public static HttpServer startServer(
      String host,
      int port,
      Supplier<DatabaseReadiness> readinessSupplier,
      ExecutorService executor
  ) throws IOException {
    ApiRouter router = new ApiRouter();
    new HealthHandlers(readinessSupplier).registerRoutes(router);
    return bindAndStartServer(host, port, router, executor);
  }

  public static HttpServer startFullServer(
      AppConfig config,
      AuthSettings authSettings,
      DatabaseManager dbManager,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock,
      ExecutorService executor
  ) throws IOException {
    return startFullServer(
        config.appHost(),
        config.appPort(),
        authSettings,
        MarketplaceSettings.load(),
        dbManager,
        emailSender,
        googleVerifier,
        rateLimiter,
        clock,
        executor
    );
  }

  public static HttpServer startFullServer(
      AppConfig config,
      AuthSettings authSettings,
      MarketplaceSettings marketplaceSettings,
      DatabaseManager dbManager,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock,
      ExecutorService executor
  ) throws IOException {
    return startFullServer(
        config.appHost(),
        config.appPort(),
        authSettings,
        marketplaceSettings,
        dbManager,
        emailSender,
        googleVerifier,
        rateLimiter,
        clock,
        executor
    );
  }

  public static HttpServer startFullServer(
      String host,
      int port,
      AuthSettings authSettings,
      DatabaseManager dbManager,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock,
      ExecutorService executor
  ) throws IOException {
    return startFullServer(
        host,
        port,
        authSettings,
        MarketplaceSettings.load(),
        dbManager,
        emailSender,
        googleVerifier,
        rateLimiter,
        clock,
        executor
    );
  }

  public static HttpServer startFullServer(
      String host,
      int port,
      AuthSettings authSettings,
      MarketplaceSettings marketplaceSettings,
      DatabaseManager dbManager,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock,
      ExecutorService executor
  ) throws IOException {
    UserDao userDao = new UserDao(dbManager);
    SessionDao sessionDao = new SessionDao(dbManager);
    ChallengeDao challengeDao = new ChallengeDao(dbManager);
    AuthService authService = new AuthService(
        authSettings,
        userDao,
        sessionDao,
        challengeDao,
        new PasswordHasher(),
        emailSender,
        googleVerifier,
        rateLimiter,
        clock
    );
    AuthGuard authGuard = new AuthGuard(authService);
    ListingDao listingDao = new ListingDao(dbManager);
    ModerationDao moderationDao = new ModerationDao(dbManager);
    NotificationDao notificationDao = new NotificationDao(dbManager);
    WishlistDao wishlistDao = new WishlistDao(dbManager);
    PhotoStorageService photoStorage = new PhotoStorageService(marketplaceSettings);
    ListingService listingService = new ListingService(listingDao, photoStorage);
    ModerationService moderationService = new ModerationService(listingDao, moderationDao, photoStorage);
    NotificationService notificationService = new NotificationService(notificationDao);
    WishlistService wishlistService = new WishlistService(wishlistDao, listingDao);
    ConversationDao conversationDao = new ConversationDao(dbManager);
    MessageDao messageDao = new MessageDao(dbManager);
    MessagingService messagingService = new MessagingService(conversationDao, messageDao);
    TrustDao trustDao = new TrustDao(dbManager);

    ApiRouter router = new ApiRouter();
    new HealthHandlers(dbManager::checkReadiness).registerRoutes(router);
    new AuthHandlers(authService, authGuard).registerRoutes(router);
    new ListingHandlers(listingService, moderationService, authGuard, authSettings, marketplaceSettings, rateLimiter)
        .registerRoutes(router);
    new AdminModerationHandlers(moderationService, authGuard, authSettings, rateLimiter).registerRoutes(router);
    new NotificationHandlers(notificationService, authGuard, authSettings).registerRoutes(router);
    new WishlistHandlers(wishlistService, authGuard, authSettings, rateLimiter).registerRoutes(router);
    new MessagingHandlers(messagingService, authGuard, authSettings, rateLimiter).registerRoutes(router);
    new TrustHandlers(trustDao, authGuard, authSettings, rateLimiter).registerRoutes(router);
    return bindAndStartServer(host, port, router, executor);
  }

  private static HttpServer bindAndStartServer(
      String host,
      int port,
      ApiRouter router,
      ExecutorService executor
  ) throws IOException {
    HttpServer server = HttpServer.create(new InetSocketAddress(host, port), 0);
    server.createContext("/api/", router);
    server.createContext("/api", router);
    server.setExecutor(executor);
    server.start();
    return server;
  }

  public static void main(String[] args) throws IOException {
    AppConfig config = AppConfig.load();
    AuthSettings authSettings = AuthSettings.load(config);
    MarketplaceSettings marketplaceSettings = MarketplaceSettings.load();
    DatabaseManager dbManager = new DatabaseManager(config);
    EmailSender emailSender = EmailSender.fromSettings(authSettings);
    GoogleTokenVerifier googleVerifier = GoogleTokenVerifier.fromSettings(authSettings);
    RateLimiter rateLimiter = new RateLimiter(Clock.systemUTC());
    ExecutorService executor = createBoundedExecutor();

    HttpServer server = startFullServer(
        config,
        authSettings,
        marketplaceSettings,
        dbManager,
        emailSender,
        googleVerifier,
        rateLimiter,
        Clock.systemUTC(),
        executor
    );
    int boundPort = server.getAddress().getPort();

    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      System.out.println("[UniMart] Shutting down HTTP server...");
      server.stop(1);
      executor.shutdownNow();
    }, "unimart-shutdown"));

    System.out.println("[UniMart] Backend started on http://" + config.appHost() + ":" + boundPort);
    System.out.println("[UniMart] Health endpoint:    http://" + config.appHost() + ":" + boundPort + "/api/health");
    System.out.println("[UniMart] Readiness endpoint: http://" + config.appHost() + ":" + boundPort + "/api/ready");
    System.out.println("[UniMart] Auth delivery:      SMTP configured=" + emailSender.isConfigured()
        + ", Google configured=" + googleVerifier.isConfigured());
    System.out.println("[UniMart] Target DB:          " + dbManager.safeJdbcTarget()
        + " (credentials configured: " + config.hasDatabaseCredentials() + ")");
  }
}
