import XCTest

@MainActor
final class RistakUITests: XCTestCase {
    private var launchedApp: XCUIApplication?

    override func tearDown() {
        launchedApp?.terminate()
        launchedApp = nil
        super.tearDown()
    }

    func testSyntheticAppLaunchesWithoutNetwork() {
        let app = launchSyntheticApp(chatCount: 5_000)

        XCTAssertTrue(
            element(in: app, identifier: "synthetic-root").waitForExistence(timeout: 8),
            "El modo sintético debe quedar utilizable sin sesión ni red."
        )
        XCTAssertTrue(element(in: app, identifier: "synthetic-chat-list").exists)
        XCTAssertTrue(element(in: app, identifier: "synthetic-chat-count").exists)
    }

    func testSearchOpensHistoryAndAppointment() {
        let app = launchSyntheticApp(chatCount: 10_000)
        let search = app.textFields["synthetic-search"]

        XCTAssertTrue(search.waitForExistence(timeout: 8))
        focusAndType("10000", into: search, app: app)

        let lastRow = element(in: app, identifier: "synthetic-chat-row-9999")
        XCTAssertTrue(
            lastRow.waitForExistence(timeout: 2),
            "La búsqueda debe encontrar de inmediato un contacto al final de 10k filas."
        )
        dismissKeyboard(in: app)
        lastRow.tap()

        XCTAssertTrue(
            element(in: app, identifier: "synthetic-history").waitForExistence(timeout: 2),
            "El historial debe abrir sin esperar una respuesta de red."
        )

        let schedule = app.buttons["synthetic-schedule"]
        XCTAssertTrue(schedule.exists)
        schedule.tap()
        XCTAssertTrue(
            element(in: app, identifier: "synthetic-appointment").waitForExistence(timeout: 2)
        )
    }

    func testNewChatSurfaceIsImmediate() {
        let app = launchSyntheticApp(chatCount: 5_000)
        let newChat = app.buttons["synthetic-new-chat"]

        XCTAssertTrue(newChat.waitForExistence(timeout: 8))
        newChat.tap()
        XCTAssertTrue(
            element(in: app, identifier: "synthetic-new-chat-sheet").waitForExistence(timeout: 2)
        )
    }

    func testRealInboxStartsWithSearchDrawerVisible() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-ristak-ui-testing",
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX"
        ]
        app.launchEnvironment = [
            "RISTAK_UI_TEST_MODE": "inbox-presentation",
            "RISTAK_NETWORK_ACCESS": "disabled"
        ]
        launchedApp = app
        app.launch()

        XCTAssertTrue(
            element(in: app, identifier: "inbox-presentation-root")
                .waitForExistence(timeout: 8)
        )
        let search = app.searchFields["Buscar chats"]
        XCTAssertTrue(
            search.waitForExistence(timeout: 3),
            "El InboxScreen real debe presentar Buscar chats desde el arranque."
        )
        XCTAssertTrue(
            search.isHittable,
            "El buscador no debe iniciar colapsado como si la lista ya tuviera scroll."
        )
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Inbox real con buscador visible al abrir"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    func testLongActivityMarkersStayInsideTheChatWindow() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-ristak-ui-testing",
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX"
        ]
        app.launchEnvironment = [
            "RISTAK_UI_TEST_MODE": "activity-markers",
            "RISTAK_NETWORK_ACCESS": "disabled"
        ]
        launchedApp = app
        app.launch()

        XCTAssertTrue(
            element(in: app, identifier: "activity-markers-harness-root")
                .waitForExistence(timeout: 8)
        )
        let appointment = element(
            in: app,
            identifier: "ristak-activity-marker-card-appointment-long"
        )
        let payment = element(
            in: app,
            identifier: "ristak-activity-marker-card-payment-long"
        )
        XCTAssertTrue(appointment.waitForExistence(timeout: 3))
        XCTAssertTrue(payment.waitForExistence(timeout: 3))

        let window = app.windows.firstMatch.frame
        for marker in [appointment, payment] {
            XCTAssertGreaterThan(marker.frame.minX, window.minX)
            XCTAssertLessThan(marker.frame.maxX, window.maxX)
            XCTAssertLessThan(marker.frame.width, window.width)
            XCTAssertGreaterThan(marker.frame.height, 40)
        }

        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Marcadores de cita y pago dentro del chat"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    func testNightChatMediaKeepsItsFrameWhileContentLoads() {
        let app = XCUIApplication()
        app.launchArguments = [
            "-ristak-ui-testing",
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX",
            "-AppleInterfaceStyle", "Dark"
        ]
        app.launchEnvironment = [
            "RISTAK_UI_TEST_MODE": "chat-appearance",
            "RISTAK_NETWORK_ACCESS": "disabled"
        ]
        launchedApp = app
        app.launch()

        XCTAssertTrue(
            element(in: app, identifier: "chat-appearance-harness-root")
                .waitForExistence(timeout: 8)
        )
        let imageRow = element(in: app, identifier: "chat-appearance-row-night-image")
        let videoRow = element(in: app, identifier: "chat-appearance-row-night-video")
        XCTAssertTrue(imageRow.waitForExistence(timeout: 3))
        XCTAssertTrue(videoRow.waitForExistence(timeout: 3))

        let initialImageFrame = imageRow.frame
        let initialVideoFrame = videoRow.frame
        let hydrate = app.buttons["chat-appearance-hydrate-media"]
        XCTAssertTrue(hydrate.waitForExistence(timeout: 3))
        hydrate.tap()

        let settled = expectation(description: "La media terminó de hidratarse y decodificarse")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { settled.fulfill() }
        wait(for: [settled], timeout: 2)

        XCTAssertEqual(imageRow.frame, initialImageFrame)
        XCTAssertEqual(videoRow.frame, initialVideoFrame)
        XCTAssertGreaterThan(initialImageFrame.height, 180)
        XCTAssertGreaterThan(initialVideoFrame.height, 180)

        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Chat iOS oscuro con media full-bleed y geometría estable"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    private func openRealCachedThread(withUpdates: Bool = false, atBoundary: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-ristak-ui-testing",
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX"
        ]
        if withUpdates { app.launchArguments.append("-ristak-thread-updates") }
        if atBoundary { app.launchArguments.append("-ristak-thread-boundary") }
        app.launchEnvironment = [
            "RISTAK_UI_TEST_MODE": "conversation-scroll",
            "RISTAK_NETWORK_ACCESS": "disabled"
        ]
        launchedApp = app
        app.launch()
        let open = element(in: app, identifier: "open-scroll-fixture")
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        open.tap()
        return app
    }

    /// SwiftUI puede materializar texto fuera del área visible. Medimos su posición
    /// respecto al campo de escritura, incluyendo el espacio para la hora del mensaje.
    private func assertLatestMessageBesideComposer(
        in app: XCUIApplication, number: Int = 100, file: StaticString = #filePath, line: UInt = #line
    ) {
        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        let draft = app.textFields["ristak-conversation-draft"].firstMatch
        let latest = app.staticTexts.matching(NSPredicate(format: "label == %@", "Mensaje de prueba \(number)")).firstMatch
        guard history.waitForExistence(timeout: 8), draft.waitForExistence(timeout: 5),
              latest.waitForExistence(timeout: 8) else {
            XCTFail("El historial, el último mensaje y el campo de escritura deben estar presentes.", file: file, line: line)
            return
        }
        let message = latest.frame
        let viewport = history.frame.intersection(app.frame)
        XCTAssertEqual(viewport.width, app.windows.firstMatch.frame.width, accuracy: 1, file: file, line: line)
        XCTAssertLessThan(message.minX - viewport.minX, 32, "Margen lateral inesperado.", file: file, line: line)
        XCTAssertTrue(viewport.contains(message), "Mensaje \(message), historial visible \(viewport).", file: file, line: line)
        let gap = draft.frame.minY - message.maxY
        XCTAssertGreaterThanOrEqual(gap, 0, "El compositor cubrió el mensaje.", file: file, line: line)
        XCTAssertLessThanOrEqual(gap, 64, "El último mensaje quedó demasiado arriba del compositor.", file: file, line: line)
    }

    func testRealConversationOpensOnLatestCachedMessageOnFirstTap() {
        let app = openRealCachedThread()
        assertLatestMessageBesideComposer(in: app)
        XCTAssertFalse(app.buttons["ristak-conversation-scroll-to-bottom"].exists)
    }

    func testDelayedHistoryAndIncomingMessagesRespectTheCurrentReadingPosition() throws {
        let app = openRealCachedThread(withUpdates: true)
        assertLatestMessageBesideComposer(in: app)
        app.buttons["deliver-recent-100"].tap()
        assertLatestMessageBesideComposer(in: app, number: 101)

        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        let bottom = element(in: app, identifier: "ristak-conversation-scroll-to-bottom")
        history.swipeDown(velocity: .fast)
        XCTAssertTrue(bottom.waitForExistence(timeout: 5))
        // Invertir la dirección antes de que termine la petición anterior.
        history.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.65))
            .press(forDuration: 0.1, thenDragTo: history.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.45)),
                   withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(bottom.exists)
        let visible = history.frame.intersection(app.frame)
        let middle = visible.insetBy(dx: 0, dy: visible.height * 0.30)
        let messages = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Mensaje de prueba "))
        let row = try XCTUnwrap(messages.allElementsBoundByIndex.first { middle.contains($0.frame) })
        let label = row.label
        let original = row.frame
        let reading = app.staticTexts[label].firstMatch
        let older = app.buttons["deliver-history"]
        older.tap()
        XCTAssertTrue(older.waitForNonExistence(timeout: 5))
        XCTAssertTrue(reading.isHittable, "Se perdió \(label) al insertar la página.")
        XCTAssertEqual(reading.frame.minY, original.minY, accuracy: 3)
        XCTAssertEqual(reading.frame.minX, original.minX, accuracy: 1)
        app.buttons["deliver-recent-101"].tap()
        XCTAssertTrue(app.buttons["deliver-recent-102"].waitForExistence(timeout: 5))
        XCTAssertTrue(reading.isHittable)
        XCTAssertEqual(reading.frame.minY, original.minY, accuracy: 3)
        XCTAssertEqual(reading.frame.minX, original.minX, accuracy: 1)
        bottom.tap()
        assertLatestMessageBesideComposer(in: app, number: 102)
    }

    func testCompletingTheFirstDayPreservesReadingAtTheHistoryBoundary() {
        let app = openRealCachedThread(withUpdates: true, atBoundary: true)
        assertLatestMessageBesideComposer(in: app, number: 16)
        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        let first = app.staticTexts["Mensaje de prueba 1"].firstMatch
        // La distancia de un flick depende de la velocidad del simulador.
        // Preparar el borde con arrastres sin inercia. La entrega y la
        // medición posterior ocurren una sola vez y sin corregir el gesto.
        let from = history.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.28))
        let to = history.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.86))
        for _ in 0..<5 {
            if first.exists && first.isHittable { break }
            from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.35)
        }
        guard first.exists && first.isHittable else {
            return XCTFail("El gesto no alcanzó el primer mensaje antes de entregar el historial.")
        }
        let reading = app.staticTexts["Mensaje de prueba 3"].firstMatch
        XCTAssertTrue(reading.isHittable)
        let original = reading.frame
        let older = app.buttons["deliver-history"]
        older.tap()
        XCTAssertTrue(older.waitForNonExistence(timeout: 5))
        XCTAssertTrue(reading.isHittable)
        XCTAssertEqual(reading.frame.minY, original.minY, accuracy: 3)
        XCTAssertEqual(reading.frame.minX, original.minX, accuracy: 1)
    }

    func testLastMessageStaysBesideComposerWhenKeyboardOpensAndCloses() {
        let app = openRealCachedThread()
        assertLatestMessageBesideComposer(in: app)

        let draft = app.textFields["ristak-conversation-draft"].firstMatch
        draft.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 8))
        assertLatestMessageBesideComposer(in: app)

        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        history.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.55)).tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        assertLatestMessageBesideComposer(in: app)
    }

    func testKeyboardKeepsTheReaderInOlderMessages() {
        let app = openRealCachedThread()
        assertLatestMessageBesideComposer(in: app)

        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        let bottom = element(in: app, identifier: "ristak-conversation-scroll-to-bottom")
        history.swipeDown(velocity: .fast)
        history.swipeDown(velocity: .fast)
        XCTAssertTrue(bottom.waitForExistence(timeout: 5))

        let draft = app.textFields["ristak-conversation-draft"].firstMatch
        draft.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 8))
        XCTAssertTrue(bottom.exists, "Abrir el teclado debe respetar la lectura del historial.")

        history.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.55)).tap()
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertTrue(bottom.exists, "Cerrar el teclado debe dejar visible la flecha.")
    }

    func testReopeningConversationStartsAtLatestAfterReadingHistory() {
        let app = openRealCachedThread()
        assertLatestMessageBesideComposer(in: app)

        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        history.swipeDown(velocity: .fast)
        XCTAssertTrue(element(in: app, identifier: "ristak-conversation-scroll-to-bottom").waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()

        let open = element(in: app, identifier: "open-scroll-fixture")
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        open.tap()
        assertLatestMessageBesideComposer(in: app)
    }

    func testScrollToBottomWinsWithOneTapWhileHistoryStillHasMomentum() {
        let app = openRealCachedThread()
        let history = app.scrollViews["ristak-conversation-history"].firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 8))

        history.swipeDown(velocity: .fast)
        history.swipeDown(velocity: .fast)

        let button = element(in: app, identifier: "ristak-conversation-scroll-to-bottom")
        XCTAssertTrue(
            button.waitForExistence(timeout: 3),
            "La flecha debe aparecer al alejarse del último mensaje."
        )

        // Un último flick deja al ScrollView desacelerando. El botón se toca una
        // sola vez: la prueba no contiene reintentos que puedan ocultar la carrera.
        history.swipeDown(velocity: .fast)
        button.tap()

        XCTAssertTrue(
            button.waitForNonExistence(timeout: 5),
            "La flecha debe ocultarse al quedar otra vez en el fondo."
        )
        assertLatestMessageBesideComposer(in: app)

        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Flecha de chat regresa al último mensaje con un toque"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    func testLaunchPerformanceWithFiveThousandChats() {
        measure(metrics: [XCTApplicationLaunchMetric(waitUntilResponsive: true)]) {
            let app = configuredSyntheticApp(chatCount: 5_000)
            app.launch()
            XCTAssertTrue(
                element(in: app, identifier: "synthetic-root").waitForExistence(timeout: 8)
            )
            app.terminate()
        }
    }

    /// Prueba prolongada opt-in del render, búsqueda y scroll del harness.
    /// No reemplaza una prueba E2E de backend, proveedores o datos productivos.
    /// `run-ios-chat-soak.sh` controla volumen/iteraciones sin sesión ni red.
    func testSyntheticChatSoak() {
        let environment = ProcessInfo.processInfo.environment
        let requestedCount = Int(environment["RISTAK_SOAK_CHAT_COUNT"] ?? "10000")
            ?? 10_000
        let chatCount = min(max(requestedCount, 1_000), 50_000)
        let requestedIterations = Int(environment["RISTAK_SOAK_ITERATIONS"] ?? "100")
            ?? 100
        let iterations = min(max(requestedIterations, 10), 2_000)

        let app = launchSyntheticApp(chatCount: chatCount)
        let list = element(in: app, identifier: "synthetic-chat-list")
        XCTAssertTrue(list.waitForExistence(timeout: 8))

        for iteration in 0..<iterations {
            if iteration.isMultiple(of: 7), iteration > 0 {
                list.swipeDown()
            } else {
                list.swipeUp()
            }

            if iteration.isMultiple(of: 25) {
                XCTAssertEqual(app.state, .runningForeground)
                XCTAssertTrue(list.exists)
            }
        }

        let search = app.textFields["synthetic-search"]
        XCTAssertTrue(search.exists)
        focusAndType(String(chatCount), into: search, app: app)
        XCTAssertTrue(
            element(in: app, identifier: "synthetic-chat-row-\(chatCount - 1)")
                .waitForExistence(timeout: 2),
            "La lista debe seguir respondiendo después del soak."
        )
    }

    /// Smoke de las vistas REALES (RootView → Login o MainShell). Es opt-in
    /// porque puede usar la sesión ya existente del simulador y su servidor
    /// configurado. Nunca recibe ni imprime credenciales desde el test.
    func testLiveAppSurfaceSmokeOptIn() throws {
        guard ProcessInfo.processInfo.environment["RISTAK_LIVE_SMOKE"] == "1" else {
            throw XCTSkip("Smoke real opt-in; usa RISTAK_LIVE_SMOKE=1 para ejecutarlo.")
        }

        let app = XCUIApplication()
        app.launchArguments = [
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX"
        ]
        launchedApp = app
        app.launch()

        let contentRoot = app.descendants(matching: .any)
            .matching(NSPredicate(
                format: "identifier == %@ OR identifier == %@",
                "ristak-login-root",
                "ristak-main-root"
            ))
            .firstMatch
        XCTAssertTrue(
            contentRoot.waitForExistence(timeout: 20),
            "La app real debe salir del splash y presentar login o shell."
        )

        if element(in: app, identifier: "ristak-login-root").exists {
            let emailField = app.textFields["ristak-login-email"]
            XCTAssertTrue(emailField.exists)
            XCTAssertEqual(emailField.placeholderValue, "Correo")
            XCTAssertTrue(app.secureTextFields["ristak-login-password"].exists)
            XCTAssertTrue(app.buttons["ristak-login-submit"].exists)
            XCTAssertFalse(
                app.staticTexts["Ristak detecta tu cuenta automáticamente con tu correo."].exists
            )
        } else {
            XCTAssertTrue(element(in: app, identifier: "ristak-main-shell").exists)
            let inboxSearch = app.searchFields["Buscar chats"]
            XCTAssertTrue(
                inboxSearch.waitForExistence(timeout: 5),
                "Chats debe abrir con el buscador visible, no colapsado como si la lista ya estuviera desplazada."
            )
            XCTAssertTrue(
                inboxSearch.isHittable,
                "El buscador inicial debe estar completamente presentado y listo para tocarse."
            )
        }
    }

    @discardableResult
    private func launchSyntheticApp(chatCount: Int) -> XCUIApplication {
        let app = configuredSyntheticApp(chatCount: chatCount)
        launchedApp = app
        app.launch()
        return app
    }

    private func configuredSyntheticApp(chatCount: Int) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-ristak-ui-testing",
            "-AppleLanguages", "(es)",
            "-AppleLocale", "es_MX"
        ]
        app.launchEnvironment = [
            "RISTAK_UI_TEST_MODE": "synthetic",
            "RISTAK_SYNTHETIC_CHAT_COUNT": String(chatCount),
            // Evidencia revisable de que el harness jamás debe usar la red.
            "RISTAK_NETWORK_ACCESS": "disabled"
        ]
        return app
    }

    private func focusAndType(
        _ text: String,
        into field: XCUIElement,
        app: XCUIApplication
    ) {
        let focusControl = app.buttons["synthetic-search-focus"]
        XCTAssertTrue(focusControl.waitForExistence(timeout: 3))
        focusControl.tap()

        // `FocusState` es la fuente determinista. Esperar el teclado evita la
        // carrera que antes hacía `typeText` en el frame del tap.
        XCTAssertTrue(
            app.keyboards.firstMatch.waitForExistence(timeout: 3),
            "El campo de búsqueda debe obtener foco antes de escribir."
        )
        field.typeText(text)
    }

    private func dismissKeyboard(in app: XCUIApplication) {
        guard app.keyboards.firstMatch.exists else { return }
        let submitKey = app.keyboards.buttons["Search"]
        XCTAssertTrue(submitKey.waitForExistence(timeout: 2))
        submitKey.tap()
        XCTAssertTrue(
            app.keyboards.firstMatch.waitForNonExistence(timeout: 2),
            "La búsqueda debe cerrar el teclado antes de abrir una fila."
        )
    }

    private func element(
        in app: XCUIApplication,
        identifier: String
    ) -> XCUIElement {
        app.descendants(matching: .any)[identifier]
    }
}
