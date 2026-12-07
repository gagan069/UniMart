package com.unimart;

import com.sun.net.httpserver.HttpServer;
import com.unimart.config.AppConfig;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.http.ApiRouter;
import com.unimart.http.HealthHandlers;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Supplier;

/**
 * Application entry point for the UniMart Java HTTP backend.
 */
public final class Main {
  private static final int SERVER_THREAD_POOL_SIZE = 16;

  private Main() {}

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

    HttpServer server = HttpServer.create(new InetSocketAddress(host, port), 0);
    server.createContext("/api/", router);
    server.createContext("/api", router);
    server.setExecutor(executor);
    server.start();
    return server;
  }

  public static void main(String[] args) throws IOException {
    AppConfig config = AppConfig.load();
    DatabaseManager dbManager = new DatabaseManager(config);
    ExecutorService executor = Executors.newFixedThreadPool(SERVER_THREAD_POOL_SIZE);

    HttpServer server = startServer(config, dbManager::checkReadiness, executor);
    int boundPort = server.getAddress().getPort();

    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      System.out.println("[UniMart] Shutting down HTTP server...");
      server.stop(1);
      executor.shutdownNow();
    }, "unimart-shutdown"));

    System.out.println("[UniMart] Backend started on http://" + config.appHost() + ":" + boundPort);
    System.out.println("[UniMart] Health endpoint:    http://" + config.appHost() + ":" + boundPort + "/api/health");
    System.out.println("[UniMart] Readiness endpoint: http://" + config.appHost() + ":" + boundPort + "/api/ready");
    System.out.println("[UniMart] Target DB:          " + dbManager.safeJdbcTarget()
        + " (credentials configured: " + config.hasDatabaseCredentials() + ")");
  }
}
