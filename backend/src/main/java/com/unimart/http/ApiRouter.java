package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Minimal, explicit method + exact/parameterized-path HTTP router for JDK HttpServer.
 * Exact routes always take precedence over parameterized templates (e.g. /api/listings/mine
 * before /api/listings/{id}). Handles 404, 405 (with Allow header), controlled ApiExceptions,
 * and safe 500 responses.
 */
public class ApiRouter implements HttpHandler {
  public static final String PATH_PARAMS_ATTR = "unimart.pathParams";

  @FunctionalInterface
  public interface RouteHandler {
    void handle(HttpExchange exchange) throws IOException;
  }

  private record PatternRoute(String template, List<String> segments, Map<String, RouteHandler> methodHandlers) {
    Map<String, String> match(String[] actualSegments) {
      if (actualSegments.length != segments.size()) {
        return null;
      }
      Map<String, String> params = new LinkedHashMap<>();
      for (int i = 0; i < segments.size(); i++) {
        String patternSeg = segments.get(i);
        String actualSeg = actualSegments[i];
        if (patternSeg.startsWith("{") && patternSeg.endsWith("}") && patternSeg.length() > 2) {
          if (actualSeg.isBlank()) {
            return null;
          }
          params.put(patternSeg.substring(1, patternSeg.length() - 1), actualSeg);
        } else if (!patternSeg.equals(actualSeg)) {
          return null;
        }
      }
      return params;
    }
  }

  private final Map<String, Map<String, RouteHandler>> routes = new LinkedHashMap<>();
  private final Map<String, PatternRoute> patternRoutes = new LinkedHashMap<>();

  public ApiRouter register(String method, String path, RouteHandler handler) {
    String normalizedMethod = Objects.requireNonNull(method).trim().toUpperCase();
    String normalizedPath = normalizePath(Objects.requireNonNull(path));
    Objects.requireNonNull(handler);
    if (normalizedPath.contains("{")) {
      PatternRoute route = patternRoutes.computeIfAbsent(normalizedPath, key -> {
        String[] parts = splitSegments(key);
        return new PatternRoute(key, List.of(parts), new LinkedHashMap<>());
      });
      route.methodHandlers().put(normalizedMethod, handler);
    } else {
      routes.computeIfAbsent(normalizedPath, ignored -> new LinkedHashMap<>())
          .put(normalizedMethod, handler);
    }
    return this;
  }

  @SuppressWarnings("unchecked")
  public static Map<String, String> pathParams(HttpExchange exchange) {
    Object attr = exchange.getAttribute(PATH_PARAMS_ATTR);
    if (attr instanceof Map<?, ?> map) {
      return (Map<String, String>) map;
    }
    return Map.of();
  }

  @Override
  public void handle(HttpExchange exchange) throws IOException {
    String path = normalizePath(exchange.getRequestURI().getPath());
    String method = exchange.getRequestMethod() == null ? "" : exchange.getRequestMethod().trim().toUpperCase();

    try {
      Map<String, RouteHandler> methodHandlers = routes.get(path);
      if (methodHandlers == null) {
        String[] actualSegments = splitSegments(path);
        for (PatternRoute candidate : new ArrayList<>(patternRoutes.values())) {
          Map<String, String> matchedParams = candidate.match(actualSegments);
          if (matchedParams != null) {
            exchange.setAttribute(PATH_PARAMS_ATTR, matchedParams);
            methodHandlers = candidate.methodHandlers();
            break;
          }
        }
      }
      if (methodHandlers == null) {
        JsonUtil.sendJson(exchange, 404, Map.of(
            "error", "Not Found",
            "message", "API endpoint not found",
            "path", path
        ));
        return;
      }

      RouteHandler handler = methodHandlers.get(method);
      if (handler == null) {
        exchange.getResponseHeaders().set("Allow", String.join(", ", methodHandlers.keySet()));
        JsonUtil.sendJson(exchange, 405, Map.of(
            "error", "Method Not Allowed",
            "message", "HTTP method " + method + " is not supported for " + path
        ));
        return;
      }

      handler.handle(exchange);
    } catch (ApiException ex) {
      ex.headers().forEach((name, value) -> exchange.getResponseHeaders().set(name, value));
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("error", ex.error());
      if (ex.code() != null && !ex.code().isBlank()) {
        body.put("code", ex.code());
      }
      body.put("message", ex.getMessage());
      if (ex.headers().containsKey("Retry-After")) {
        try {
          body.put("retryAfterSeconds", Long.parseLong(ex.headers().get("Retry-After")));
        } catch (NumberFormatException ignored) {
          // ignore malformed retry header
        }
      }
      JsonUtil.sendJson(exchange, ex.statusCode(), body);
    } catch (Exception ex) {
      System.err.println("[HTTP] Unhandled exception on " + method + " " + path + ": " + ex.getClass().getSimpleName());
      if (!responseHeadersAlreadySent(exchange)) {
        JsonUtil.sendJson(exchange, 500, Map.of(
            "error", "Internal Server Error",
            "message", "An unexpected internal server error occurred"
        ));
      }
    } finally {
      exchange.close();
    }
  }

  static String normalizePath(String rawPath) {
    if (rawPath == null || rawPath.isBlank()) {
      return "/";
    }
    if (rawPath.length() > 1 && rawPath.endsWith("/")) {
      return rawPath.substring(0, rawPath.length() - 1);
    }
    return rawPath;
  }

  private static String[] splitSegments(String normalizedPath) {
    if ("/".equals(normalizedPath)) {
      return new String[0];
    }
    String trimmed = normalizedPath.startsWith("/") ? normalizedPath.substring(1) : normalizedPath;
    return trimmed.split("/", -1);
  }

  private static boolean responseHeadersAlreadySent(HttpExchange exchange) {
    return exchange.getResponseCode() != -1;
  }
}
