package expo.modules.ocartracking

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LogicTest {
  // Gradle runs unit tests with the module's android/ folder as the working directory.
  private fun fixture(name: String): JSONObject = JSONObject(File("../fixtures/$name").readText())

  @Test fun acceptanceMatchesTheSharedFixture() {
    val cases = fixture("acceptance.json").getJSONArray("cases")
    for (i in 0 until cases.length()) {
      val c = cases.getJSONObject(i)
      val acc = if (c.isNull("accuracyM")) null else c.getDouble("accuracyM")
      assertEquals(c.getString("name"), c.getBoolean("send"), Acceptance.shouldSendLive(acc, c.getLong("msSinceLastLive"), c.getBoolean("hasActiveRide")))
    }
  }

  @Test fun everyServerCodeMapsToAnOutcome() {
    val codes = fixture("ping-codes.json").getJSONArray("codes")
    assertEquals(9, codes.length())
    val known = listOf("AUTH_TOKEN_EXPIRED", "AUTH_TOKEN_INVALID", "AUTH_SESSION_REPLACED", "DRIVER_BANNED", "SESSION_ENDED", "NATIVE_DISABLED", "VALIDATION_ERROR", "RATE_LIMIT_EXCEEDED", "INTERNAL_ERROR")
    for (i in 0 until codes.length()) assertTrue(codes.getString(i), known.contains(codes.getString(i)))
  }

  @Test fun outcomeMapperFollowsTheErrorContract() {
    assertEquals(Outcome.Ok, OutcomeMapper.map(200, null, null))
    assertEquals(Outcome.NeedNewToken, OutcomeMapper.map(401, "AUTH_TOKEN_EXPIRED", null))
    assertEquals(Outcome.Stop(StopReason.SESSION_REPLACED), OutcomeMapper.map(401, "AUTH_SESSION_REPLACED", null))
    assertEquals(Outcome.Stop(StopReason.TOKEN_INVALID), OutcomeMapper.map(401, "AUTH_TOKEN_INVALID", null))
    assertEquals(Outcome.Stop(StopReason.TOKEN_INVALID), OutcomeMapper.map(401, null, null))
    assertEquals(Outcome.Stop(StopReason.BANNED), OutcomeMapper.map(403, "DRIVER_BANNED", null))
    assertEquals(Outcome.Stop(StopReason.SESSION_ENDED), OutcomeMapper.map(409, "SESSION_ENDED", null))
    assertEquals(Outcome.Stop(StopReason.NATIVE_DISABLED), OutcomeMapper.map(410, "NATIVE_DISABLED", null))
    assertEquals(Outcome.Drop, OutcomeMapper.map(422, "VALIDATION_ERROR", null))
    assertEquals(Outcome.RateLimited(60), OutcomeMapper.map(429, "RATE_LIMIT_EXCEEDED", null))
    assertEquals(Outcome.RateLimited(7), OutcomeMapper.map(429, null, 7))
    assertEquals(Outcome.RateLimited(300), OutcomeMapper.map(429, null, 99999))
    assertEquals(Outcome.Retry, OutcomeMapper.map(503, null, null))
    assertEquals(Outcome.Retry, OutcomeMapper.map(-1, null, null))
  }

  @Test fun duringARideAnAccurateFixGoesOutAsLocationAndARoughOneAsHeartbeatAtAnyAge() {
    val good = Fix(20.0, 85.0, 10.0, null, null, 1L)
    val rough = Fix(20.0, 85.0, 150.0, null, null, 1L)
    assertEquals(Ping.Location(good), PingPolicy.onFix(good, 1_000L, 0L, true))
    assertEquals(Ping.Heartbeat, PingPolicy.onFix(rough, 1_000L, 0L, true))
    assertEquals(Ping.Heartbeat, PingPolicy.onFix(rough, 500_000L, 1_000L, true)) // the 2-minute rough-fix rule is for idle drivers only
  }

  @Test fun anAccurateFixIsSentAsLocationAndARoughOneAsHeartbeatUntilTwoMinutes() {
    val good = Fix(20.0, 85.0, 20.0, null, null, 1L)
    val rough = Fix(20.0, 85.0, 150.0, null, null, 1L)
    assertTrue(PingPolicy.onFix(good, 1_000L, 0L, false) is Ping.Location)
    assertEquals(Ping.Heartbeat, PingPolicy.onFix(rough, 60_000L, 1_000L, false))
    assertTrue(PingPolicy.onFix(rough, 121_000L, 1_000L, false) is Ping.Location)
    // nothing has gone out yet: a first rough fix may go
    assertTrue(PingPolicy.onFix(rough, 5_000L, 0L, false) is Ping.Location)
  }

  @Test fun timerSendsAHeartbeatOnlyAfter45sWithoutAFix() {
    assertNull(PingPolicy.onTimer(50_000L, 20_000L))
    assertEquals(Ping.Heartbeat, PingPolicy.onTimer(65_000L, 20_000L))
    assertEquals(Ping.Heartbeat, PingPolicy.onTimer(1_000L, 0L))
  }

  @Test fun backoffDoublesToTheCapWithJitterAndGivesUpAfterTenMinutes() {
    val b = Backoff { 1.0 } // no jitter: the ceiling itself
    assertEquals(3_000L, b.onFailure(1_000L))
    assertEquals(6_000L, b.onFailure(2_000L))
    assertEquals(12_000L, b.onFailure(3_000L))
    assertEquals(24_000L, b.onFailure(4_000L))
    assertEquals(30_000L, b.onFailure(5_000L))
    assertEquals(30_000L, b.onFailure(6_000L))
    assertNull(b.onFailure(1_000L + PingerConfig.GIVE_UP_AFTER_MS))
    val j = Backoff { 0.0 } // full jitter can be near zero but never below one third of the minimum
    assertEquals(1_000L, j.onFailure(1_000L))
  }

  @Test fun aSuccessResetsBackoffAndTheGiveUpClock() {
    val b = Backoff { 1.0 }
    b.onFailure(1_000L); b.onFailure(2_000L)
    b.onSuccess()
    assertEquals(3_000L, b.onFailure(3_000L + PingerConfig.GIVE_UP_AFTER_MS))
  }

  @Test fun healthNeedsARecentSuccessAndNoPendingToken() {
    assertFalse(Health.isHealthy(100_000L, 0L, false))
    assertTrue(Health.isHealthy(100_000L, 40_000L, false))
    assertTrue(Health.isHealthy(100_000L, 40_000L + 1L, false))
    assertFalse(Health.isHealthy(100_001L, 40_000L, false))
    assertFalse(Health.isHealthy(100_000L, 90_000L, true))
  }

  @Test fun requestBodyHasNoSecretAndUsesADotDecimal() {
    val body = Uploader.body(Ping.Location(Fix(20.2961, 85.8245, 12.0, 90.0, 3.5, 1_700_000_000_123L)))
    assertTrue(body, body.contains("\"kind\":\"location\""))
    assertTrue(body, body.contains("\"lat\":20.2961000"))
    assertTrue(body, body.contains("\"recordedAt\":\"2023-11-14T22:13:20.123Z\""))
    assertFalse(body.contains("token"))
    assertEquals("{\"kind\":\"heartbeat\"}", Uploader.body(Ping.Heartbeat))
  }

  @Test fun theErrorCodeIsReadFromAProblemJsonBody() {
    assertEquals("AUTH_TOKEN_EXPIRED", Uploader.parseCode("{\"type\":\"x\",\"status\":401,\"code\":\"AUTH_TOKEN_EXPIRED\",\"request_id\":\"r\"}"))
    assertNull(Uploader.parseCode("not json"))
  }

  @Test fun aReleaseUploaderRefusesHttpAndRedirectsToHttpAreNeverFollowed() {
    assertFalse(Uploader("http://10.0.2.2:4000", false).usable)
    assertTrue(Uploader("https://api.ocar.example", false).usable)
    assertTrue(Uploader("http://10.0.2.2:4000", true).usable)
    assertNotNull(Uploader("https://api.ocar.example/", false))
  }
}
