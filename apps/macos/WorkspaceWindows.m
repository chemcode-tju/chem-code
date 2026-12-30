#import "ChemCode.h"

static NSString *const DesktopBridgeName = @"chemDesktop";
static NSString *const ProjectFolderBridgeName = @"chemProjectFolder";
static NSString *const FontCatalogBridgeName = @"chemFontCatalog";

@implementation ChemCode (WorkspaceWindows)

- (BOOL)windowShouldClose:(NSWindow *)window {
    return [self confirmDisconnect:[self webViewForWindow:window].terminalConnections];
}

- (NSWindow *)makeWindowWithSize:(NSSize)size autosave:(NSString *)autosaveName {
    NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
        | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        | NSWindowStyleMaskFullSizeContentView;
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height)
        styleMask:mask backing:NSBackingStoreBuffered defer:NO];
    window.contentMinSize = NSMakeSize(390, 520);
    window.title = @"Chem Code";
    BOOL main = autosaveName.length > 0;
    window.titleVisibility = main ? NSWindowTitleVisible : NSWindowTitleHidden;
    window.titlebarAppearsTransparent = YES;
    window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:main ? @"ChemCodeWorkbench" : @"ChemCodeUnifiedToolbar"];
    toolbar.allowsUserCustomization = NO;
    toolbar.displayMode = NSToolbarDisplayModeIconOnly;
    if (main) toolbar.delegate = self;
    window.toolbar = toolbar;
    window.toolbarStyle = main ? NSWindowToolbarStyleUnified : NSWindowToolbarStyleUnifiedCompact;
    window.backgroundColor = ChemShellBackgroundColor();
    window.movableByWindowBackground = NO;
    window.collectionBehavior |= NSWindowCollectionBehaviorFullScreenPrimary;
    window.releasedWhenClosed = NO;
    window.delegate = self;
    if (autosaveName.length) {
        if (![window setFrameUsingName:autosaveName]) [window center];
        window.frameAutosaveName = autosaveName;
    } else {
        [window center];
    }
    return window;
}

- (void)chromeMetricsForWindow:(NSWindow *)window
                fullscreenHint:(NSNumber *)fullscreenHint
            trafficLightsRight:(CGFloat *)rightOut
                titlebarHeight:(CGFloat *)heightOut
                    fullscreen:(BOOL *)fullscreenOut {
    BOOL fullscreen = fullscreenHint ? fullscreenHint.boolValue
        : ((window.styleMask & NSWindowStyleMaskFullScreen) != 0);
    CGFloat right = 0;
    CGFloat height = 44;
    if (!fullscreen && window) {
        [window layoutIfNeeded];
        NSRect bounds = window.contentView.bounds;
        NSRect layout = window.contentLayoutRect;
        CGFloat topInset = NSHeight(bounds) - NSMaxY(layout);
        if (topInset > height) height = ceil(topInset);
        NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
        NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
        if (closeBtn && zoomBtn && !zoomBtn.hidden) {
            NSRect closeRect = [closeBtn convertRect:closeBtn.bounds toView:nil];
            NSRect zoomRect = [zoomBtn convertRect:zoomBtn.bounds toView:nil];
            right = ceil(MAX(NSMaxX(closeRect), NSMaxX(zoomRect)));
        } else {
            right = 66;
        }
    }
    if (rightOut) *rightOut = right;
    if (heightOut) *heightOut = height;
    if (fullscreenOut) *fullscreenOut = fullscreen;
}

- (NSString *)metricsScriptForWindow:(NSWindow *)window fullscreenHint:(NSNumber *)fullscreenHint {
    CGFloat right = 0, height = 44;
    BOOL fullscreen = NO;
    [self chromeMetricsForWindow:window fullscreenHint:fullscreenHint
              trafficLightsRight:&right titlebarHeight:&height fullscreen:&fullscreen];
    return [NSString stringWithFormat:
        @"(() => {"
         "const r = document.documentElement;"
         "r.dataset.desktop = 'macos';"
         "r.dataset.appkit = '%d';"
         "r.dataset.navigationItems = '1';"
         "r.dataset.summaryTitle = '1';"
         "r.dataset.desktopFullscreen = '%d';"
         "r.style.setProperty('--desktop-traffic-lights-right', '%dpx');"
         "r.style.setProperty('--desktop-titlebar-height', '%dpx');"
         "})();",
        window == self.window ? 1 : 0, fullscreen ? 1 : 0, (int)lround(right), (int)lround(height)];
}

- (ChemWebView *)webViewForWindow:(NSWindow *)window {
    if (!window) return nil;
    if ([window.contentView isKindOfClass:ChemWebView.class]) return (ChemWebView *)window.contentView;
    for (NSView *subview in window.contentView.subviews) {
        if ([subview isKindOfClass:ChemWebView.class]) return (ChemWebView *)subview;
    }
    return nil;
}

- (void)syncChromeMetricsForWindow:(NSWindow *)window fullscreenHint:(NSNumber *)fullscreenHint {
    ChemWebView *webView = [self webViewForWindow:window];
    if (!webView || (window == self.window && fullscreenHint == nil && !self.splashView)) return;
    [webView evaluateJavaScript:[self metricsScriptForWindow:window fullscreenHint:fullscreenHint] completionHandler:nil];
}

- (void)syncChromeMetricsForWindow:(NSWindow *)window {
    [self syncChromeMetricsForWindow:window fullscreenHint:nil];
}

- (ChemWebView *)makeWebView:(WKWebViewConfiguration *)configuration forWindow:(NSWindow *)window {
    ChemWebView *view = [[ChemWebView alloc] initWithFrame:NSZeroRect configuration:configuration];
    view.navigationDelegate = self;
    view.UIDelegate = self;
    view.allowsBackForwardNavigationGestures = NO;
    view.underPageBackgroundColor = window.backgroundColor;
    return view;
}

- (WKWebViewConfiguration *)workspaceWebConfiguration {
    NSURL *marker = [self.dataDirectory URLByAppendingPathComponent:@"webkit-store-id"];
    NSError *error = nil;
    NSString *stored = [NSString stringWithContentsOfURL:marker encoding:NSUTF8StringEncoding error:&error];
    NSUUID *identifier = stored ? [[NSUUID alloc] initWithUUIDString:stored] : nil;
    if (!identifier && error.code == NSFileReadNoSuchFileError) {
        identifier = NSUUID.UUID;
        if (![identifier.UUIDString writeToURL:marker atomically:YES encoding:NSUTF8StringEncoding error:&error]) {
            [self startupError:error.localizedDescription];
            return nil;
        }
    }
    if (!identifier) {
        [self startupError:@"无法读取当前工作区的浏览器数据标识。"];
        return nil;
    }
    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = [WKWebsiteDataStore dataStoreForIdentifier:identifier];
    WKUserContentController *controller = [[WKUserContentController alloc] init];
    [controller addScriptMessageHandler:self name:DesktopBridgeName];
    [controller addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld
                                           name:ProjectFolderBridgeName];
    [controller addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld
                                           name:FontCatalogBridgeName];
    WKUserScript *chromeScript = [[WKUserScript alloc]
        initWithSource:[self metricsScriptForWindow:self.window fullscreenHint:nil]
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart
        forMainFrameOnly:YES];
    [controller addUserScript:chromeScript];
    configuration.userContentController = controller;
    return configuration;
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if ([message.name isEqualToString:FontCatalogBridgeName]) {
        // Only the local preferences document may request names. Font files
        // and paths never enter the web view or a network request.
        NSURL *page = message.frameInfo.request.URL;
        if (!message.webView.window || ![self isLocal:message.webView.URL] ||
            ![self isLocal:page] || ![page.path isEqualToString:@"/settings"]) {
            reply(@[], nil);
            return;
        }
        NSFontManager *manager = NSFontManager.sharedFontManager;
        NSMutableArray *families = [NSMutableArray array];
        for (NSString *family in manager.availableFontFamilies) {
            if ([family hasPrefix:@"."] || family.length > 96) continue;
            NSString *label = [manager localizedNameForFamily:family face:nil];
            [families addObject:@{@"family":family, @"label":label.length ? label : family}];
        }
        reply(families, nil);
        return;
    }
    // A user can select just the already-bound folder in the system picker.
    // Never disclose a different selection to web content or rebind the project.
    NSWindow *window = message.webView.window;
    NSString *path = [message.body isKindOfClass:NSString.class] ? message.body : nil;
    if (![message.name isEqual:ProjectFolderBridgeName] || !message.frameInfo.isMainFrame ||
        ![self isLocal:message.frameInfo.request.URL] || ![self isLocal:message.webView.URL] ||
        !window || window.attachedSheet || !path.length || path.length > 4096 ||
        (![path hasPrefix:@"/"] && ![path hasPrefix:@"~/"]) ||
        [path.pathComponents containsObject:@".."] ||
        [path.lowercaseString.pathComponents containsObject:@"archive"]) {
        reply(@"unavailable", nil);
        return;
    }
    NSString *directory = path.stringByExpandingTildeInPath;
    NSOpenPanel *panel = NSOpenPanel.openPanel;
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.canCreateDirectories = NO;
    panel.allowsMultipleSelection = NO;
    panel.resolvesAliases = NO;
    panel.message = [NSString stringWithFormat:@"请选择已绑定的项目目录\n%@", directory];
    panel.prompt = @"选择项目目录";
    panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) {
            reply(@"cancelled", nil);
            return;
        }
        BOOL matches = [directory.pathComponents isEqual:panel.URL.path.pathComponents];
        reply(matches ? @"selected" : @"different", nil);
    }];
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.name isEqualToString:DesktopBridgeName]) return;
    if (![message.body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *payload = (NSDictionary *)message.body;
    NSString *action = [payload[@"action"] isKindOfClass:NSString.class] ? payload[@"action"] : nil;
    NSWindow *targetWindow = message.webView.window ?: self.window;
    if ([action isEqualToString:@"terminal-activity"]) {
        NSURL *url = message.frameInfo.request.URL;
        if (message.frameInfo.isMainFrame && [self isLocal:url] &&
            ([url.path isEqual:@"/terminal"] || [url.path hasPrefix:@"/terminal/"]) &&
            [message.webView isKindOfClass:ChemWebView.class] && [payload[@"count"] isKindOfClass:NSNumber.class]) {
            ((ChemWebView *)message.webView).terminalConnections = [payload[@"count"] unsignedIntegerValue];
        }
    } else if ([action isEqualToString:@"toolbar"]) {
        if (message.webView == self.webView && message.frameInfo.isMainFrame &&
            [self isLocal:message.frameInfo.request.URL] && [payload[@"actions"] isKindOfClass:NSArray.class]) {
            [self updateToolbar:payload];
        }
    } else if ([action isEqualToString:@"drag"]) {
        ChemWebView *webView = [message.webView isKindOfClass:ChemWebView.class] ? (ChemWebView *)message.webView : nil;
        NSEvent *event = webView.lastMouseDownEvent;
        if (targetWindow && event && event.type == NSEventTypeLeftMouseDown && (NSEvent.pressedMouseButtons & 1) != 0) {
            [targetWindow performWindowDragWithEvent:event];
        }
    } else if ([action isEqualToString:@"titlebarDoubleClick"]) {
        if (!targetWindow) return;
        NSString *behavior = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
        if ([behavior isEqualToString:@"Minimize"]) {
            [targetWindow performMiniaturize:nil];
        } else if (![behavior isEqualToString:@"None"]) {
            [targetWindow performZoom:nil];
        }
    } else if ([action isEqualToString:@"theme"]) {
        NSString *mode = [payload[@"mode"] isKindOfClass:NSString.class] ? payload[@"mode"] : @"system";
        if ([mode isEqualToString:@"dark"]) {
            NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        } else if ([mode isEqualToString:@"light"]) {
            NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        } else {
            NSApp.appearance = nil;
        }
        ChemSetCanvasColors(payload[@"canvasLight"], payload[@"canvasDark"]);
        NSColor *shellColor = ChemShellBackgroundColor();
        NSMutableArray<NSWindow *> *windows = [NSMutableArray array];
        if (self.window) [windows addObject:self.window];
        [windows addObjectsFromArray:self.popups];
        for (NSWindow *window in windows) {
            window.backgroundColor = shellColor;
            [self webViewForWindow:window].underPageBackgroundColor = shellColor;
        }
    }
}

- (BOOL)isLocal:(NSURL *)url {
    return [url.scheme isEqual:self.origin.scheme] && [url.host isEqual:self.origin.host]
        && [url.port isEqual:self.origin.port];
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    NSURL *url = action.request.URL;
    if ([self isLocal:url] || [@[@"about", @"blob", @"data"] containsObject:url.scheme ?: @""]) {
        decision(action.shouldPerformDownload ? WKNavigationActionPolicyDownload : WKNavigationActionPolicyAllow);
        return;
    }
    if ((action.navigationType == WKNavigationTypeLinkActivated || !action.targetFrame)
        && [@[@"http", @"https", @"mailto"] containsObject:url.scheme ?: @""]) {
        [NSWorkspace.sharedWorkspace openURL:url];
    }
    decision(WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
        decisionHandler:(void (^)(WKNavigationResponsePolicy))decision {
    NSHTTPURLResponse *http = [response.response isKindOfClass:NSHTTPURLResponse.class]
        ? (NSHTTPURLResponse *)response.response : nil;
    BOOL attachment = [[[http valueForHTTPHeaderField:@"Content-Disposition"] lowercaseString]
        hasPrefix:@"attachment"];
    decision(!response.canShowMIMEType || attachment ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    if ([view isKindOfClass:ChemWebView.class]) ((ChemWebView *)view).terminalConnections = 0;
    // The worker keeps the workspace alive if macOS reclaims WebKit. Recover
    // the view only, never repeat a chat request or restart the scheduler.
    if (self.stopping || (!self.sharedDirectory && !self.worker.running) || ![view isKindOfClass:ChemWebView.class]) return;
    ChemWebView *webView = (ChemWebView *)view;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (webView.lastWebRecovery && now - webView.lastWebRecovery < 20) {
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"工作区暂时无法显示";
        alert.informativeText = @"本地服务仍在运行。请按 ⌘R 重新载入。";
        [alert beginSheetModalForWindow:view.window completionHandler:nil];
        return;
    }
    webView.lastWebRecovery = now;
    if (view.URL && [self isLocal:view.URL]) [view reload];
    else if (view == self.webView) [view loadRequest:[self launchRequest:@"__desktop/start"]];
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (view.window) [self syncChromeMetricsForWindow:view.window];
    if (view == self.webView && [self isLocal:view.URL] && ![view.URL.path hasPrefix:@"/__desktop/"]) {
        [self dismissSplash];
    }
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation
       withError:(NSError *)error {
    if (view == self.webView && !self.stopping && !view.URL && error.code != NSURLErrorCancelled) {
        [self startupError:error.localizedDescription];
    }
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
        forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    if (![self isLocal:action.request.URL]) return nil;
    NSWindow *window = [self makeWindowWithSize:NSMakeSize(920, 640) autosave:nil];
    ChemWebView *child = [self makeWebView:configuration forWindow:window];
    child.frame = window.contentView.bounds;
    child.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [window.contentView addSubview:child];
    [self.popups addObject:window];
    [window makeKeyAndOrderFront:nil];
    [self syncChromeMetricsForWindow:window];
    return child;
}

- (void)windowWillClose:(NSNotification *)notification {
    [self.popups removeObjectIdenticalTo:notification.object];
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
    // Closing a sheet and its terminal window together can leave the bare NSWindow
    // as first responder. Preserve the user's active editor when there is one.
    NSWindow *window = notification.object;
    if (!window.firstResponder || window.firstResponder == window) {
        ChemWebView *view = [self webViewForWindow:window];
        if (view) [window makeFirstResponder:view];
    }
}

- (void)windowDidResize:(NSNotification *)notification {
    if (notification.object == self.window) [self fitToolbarItems];
    [self syncChromeMetricsForWindow:notification.object];
}

- (void)windowWillEnterFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@YES];
}

- (void)windowDidEnterFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@YES];
}

- (void)windowWillExitFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@NO];
}

- (void)windowDidExitFullScreen:(NSNotification *)notification {
    [self syncChromeMetricsForWindow:notification.object fullscreenHint:@NO];
}

- (void)webViewDidClose:(WKWebView *)view {
    if (view != self.webView && [self windowShouldClose:view.window]) [view.window close];
}

- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completion {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = !parameters.allowsDirectories;
    [panel beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        completion(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)view runJavaScriptConfirmPanelWithMessage:(NSString *)message
        initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completion {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse result) {
        completion(result == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)view navigationAction:(WKNavigationAction *)action didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)webView:(WKWebView *)view navigationResponse:(WKNavigationResponse *)response didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response
        suggestedFilename:(NSString *)filename completionHandler:(void (^)(NSURL *))completion {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = filename;
    NSWindow *window = NSApp.keyWindow ?: self.window;
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse result) {
        if (result != NSModalResponseOK) {
            completion(nil);
            return;
        }
        NSError *error = nil;
        NSURL *directory = [NSFileManager.defaultManager URLForDirectory:NSItemReplacementDirectory
            inDomain:NSUserDomainMask appropriateForURL:panel.URL create:YES error:&error];
        if (!directory) {
            [NSApp presentError:error];
            completion(nil);
            return;
        }
        NSURL *source = [directory URLByAppendingPathComponent:@"download"];
        [self.downloads setObject:@[directory, source, panel.URL] forKey:download];
        completion(source);
    }];
}

- (void)downloadDidFinish:(WKDownload *)download {
    NSArray<NSURL *> *transfer = [self.downloads objectForKey:download];
    if (!transfer) return;
    NSError *error = nil;
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *source = transfer[1], *destination = transfer[2];
    if ([files fileExistsAtPath:destination.path]) {
        [files replaceItemAtURL:destination withItemAtURL:source backupItemName:nil
                       options:0 resultingItemURL:NULL error:&error];
    } else {
        [files moveItemAtURL:source toURL:destination error:&error];
    }
    [files removeItemAtURL:transfer[0] error:nil];
    [self.downloads removeObjectForKey:download];
    if (error) [NSApp presentError:error];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData {
    NSURL *directory = [self.downloads objectForKey:download].firstObject;
    if (directory) [NSFileManager.defaultManager removeItemAtURL:directory error:nil];
    [self.downloads removeObjectForKey:download];
    if (error.code != NSURLErrorCancelled) [NSApp presentError:error];
}

// Keep native controls and the window title in sync with the one active web
// workspace. Option values cross WebKit as typed arguments, never as source.
@end
