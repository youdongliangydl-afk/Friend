// Main process only. No NSApplication, NSWindow, NSView, event tap or focus creation.
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreText/CoreText.h>
#include <node_api.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <vector>

namespace {
constexpr double duration = .960;
constexpr double readyTimeout = 5.;
constexpr double origin = 1.; // CA's beginTime=0 means "on next commit".
struct Word {
  CGMutablePathRef path=CGPathCreateMutable();
  NSDictionary *metrics;
  Word() {
    CTFontRef base=CTFontCreateUIFontForLanguage(kCTFontUIFontSystem,27,nullptr);
    auto attrs=@{(__bridge id)kCTFontVariationAttribute:@{@0x77676874:@670}};
    auto desc=CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)attrs);
    CTFontRef font=CTFontCreateCopyWithAttributes(base,27,nullptr,desc);
    NSDictionary *axes=CFBridgingRelease(CTFontCopyVariation(font));
    auto str=[[NSAttributedString alloc] initWithString:@"Friend"
      attributes:@{(__bridge id)kCTFontAttributeName:(__bridge id)font}];
    auto line=CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)str);
    CGFloat ascent=0,descent=0;
    const double advance=CTLineGetTypographicBounds(line,&ascent,&descent,nullptr);
    auto runs=CTLineGetGlyphRuns(line);
    int n=0;
    for (CFIndex k=0;k<CFArrayGetCount(runs);k++) {
      auto run=(CTRunRef)CFArrayGetValueAtIndex(runs,k);
      for(CFIndex j=0;j<CTRunGetGlyphCount(run);j++,n++) {
        CGGlyph glyph; CGPoint p;
        CTRunGetGlyphs(run,CFRangeMake(j,1),&glyph);
        CTRunGetPositions(run,CFRangeMake(j,1),&p);
        // Preserve the line's kerning and apply CSS tracking separately.
        auto affine=CGAffineTransformMake(1,0,0,-1,p.x-n*1.05,16.5+(ascent-descent)/2-p.y);
        auto sub=CTFontCreatePathForGlyph(font,glyph,&affine);
        if(sub) {CGPathAddPath(path,nullptr,sub);CGPathRelease(sub);}
      }
    }
    // RC9 offsets the word by +.3 CSS px, so center the ink at 16.2 in its 33 px line.
    auto adjust=CGAffineTransformMakeTranslation(0,16.2-CGRectGetMidY(CGPathGetPathBoundingBox(path)));
    auto aligned=CGPathCreateMutableCopyByTransformingPath(path,&adjust);
    CGPathRelease(path);path=aligned;
    auto bounds=CGPathGetPathBoundingBox(path);
    metrics=@{@"font":CFBridgingRelease(CTFontCopyPostScriptName(font)),@"glyphs":@(n),
      @"weight":axes[@0x77676874]?:@0,@"optical":axes[@0x6f70737a]?:@0,
      @"advance":@(advance-n*1.05),@"width":@(round(advance-n*1.05)),@"left":@(CGRectGetMinX(bounds)),@"right":@(CGRectGetMaxX(bounds)),
      @"inkCenterY":@(CGRectGetMidY(bounds))};
    CFRelease(line);CFRelease(font);CFRelease(desc);CFRelease(base);
  }
  ~Word(){CGPathRelease(path);}
};
Word &word(){static Word w;return w;}
struct Transaction {
  Transaction(){[CATransaction begin];[CATransaction setDisableActions:YES];}
  ~Transaction(){[CATransaction commit];}
};
static CGColorRef rgb(unsigned hex) {
  return [NSColor colorWithSRGBRed:(hex>>16)/255.0 green:((hex>>8)&255)/255.0 blue:(hex&255)/255.0 alpha:1].CGColor;
}

// Only the first main window can own a scene. All access is on AppKit's thread.
// A hidden window freezes the layer's own clock, never the renderer's event loop.
static CALayer *scene;
static __weak NSView *content;
static id motionObserver, closeObserver;
static bool mounted;
static uint64_t generation;
static double stoppedAt, deadline;
static NSString *reason;
static NSDictionary *plan;
static NSArray *timeline;

static double elapsed() {
  if (!scene) return stoppedAt;
  const double local = [scene convertTime:CACurrentMediaTime() fromLayer:nil];
  return std::clamp(local - origin, 0., deadline);
}

static void dismiss(NSString *cause = nil) {
  if (!scene) return;
  stoppedAt = elapsed();
  reason = cause;
  if (!reason && stoppedAt >= deadline)
    reason = [plan[@"ready"] boolValue] ? @"complete" : @"timeout";
  ++generation;
  if (motionObserver) {
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:motionObserver];
    motionObserver = nil;
  }
  if (closeObserver) {
    [NSNotificationCenter.defaultCenter removeObserver:closeObserver];
    closeObserver = nil;
  }
  Transaction tx;
  [scene removeFromSuperlayer];
  [scene removeAllAnimations];
  scene = nil;
  content = nil;
  plan = nil;
  timeline = nil;
}

// Clean up even if the renderer never reports ready. Visual removal is driven
// separately by CA so it cannot be delayed by this main-queue callback.
static void scheduleRemoval() {
  if (!scene || !scene.speed) return;
  const double remaining = deadline - elapsed();
  if (remaining <= 0) return dismiss();
  const uint64_t key = ++generation;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)ceil(remaining * NSEC_PER_SEC)),
                 dispatch_get_main_queue(), ^{
    if (generation == key) scheduleRemoval();
  });
}

static void visible(bool next) {
  if (!scene || next == (scene.speed != 0)) return;
  if (elapsed() >= deadline) return dismiss();
  const double now = CACurrentMediaTime();
  const double here = [scene convertTime:now fromLayer:nil];
  const double parent = [scene.superlayer convertTime:now fromLayer:nil];
  ++generation;
  {
    Transaction tx;
    scene.speed = next ? 1 : 0;
    scene.timeOffset = next ? 0 : here;
    scene.beginTime = next ? parent - here : 0;
  }
  // Submit before returning to Electron's potentially busy startup task.
  [CATransaction flush];
  scheduleRemoval();
}

static bool number(id value) {
  return [value isKindOfClass:NSNumber.class] &&
    CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID() &&
    std::isfinite([value doubleValue]) && fabs([value doubleValue]) <= 1e5;
}

static bool valid(NSDictionary *cfg, CALayer *host) {
  if (!host || ![cfg isKindOfClass:NSDictionary.class]) return false;
  for (NSString *key in @[@"width", @"height", @"dpr"]) {
    if (!number(cfg[key]) || [cfg[key] doubleValue] < 1) return false;
  }
  if ([cfg[@"dpr"] doubleValue] > 4 ||
      fabs([cfg[@"width"] doubleValue] - host.bounds.size.width) >= 1 ||
      fabs([cfg[@"height"] doubleValue] - host.bounds.size.height) >= 1) return false;
  for (NSString *key in @[@"dark", @"ready", @"rail"]) {
    if (!cfg[key] || CFGetTypeID((__bridge CFTypeRef)cfg[key]) != CFBooleanGetTypeID()) return false;
  }
  if ([cfg[@"rail"] boolValue] && ![cfg[@"ready"] boolValue]) return false;
  NSArray *rows = cfg[@"frames"];
  if (![rows isKindOfClass:NSArray.class] || rows.count < 2 || rows.count > 160) return false;
  double last = -1;
  for (NSArray *row in rows) {
    if (![row isKindOfClass:NSArray.class] || row.count != 14) return false;
    for (id value in row) if (!number(value)) return false;
    if ([row[0] doubleValue] <= last || [row[4] doubleValue] <= 0 ||
        [row[7] doubleValue] <= 0 || [row[7] doubleValue] > 128 ||
        [row[12] doubleValue] < 0 || [row[12] doubleValue] > 1 ||
        [row[13] doubleValue] < 0 || [row[13] doubleValue] > 1) return false;
    last = [row[0] doubleValue];
  }
  return [rows.firstObject[0] doubleValue] == 0 && last == duration * 1000 &&
    [word().metrics[@"glyphs"] intValue] == 6 && [word().metrics[@"weight"] intValue] == 670;
}

// All row times are absolute milliseconds on the same pauseable local clock.
// Keep the effective rows, since an earlier retarget may already be in flight.
static NSArray *sample(NSArray *rows, double ms) {
  NSArray *a = rows.firstObject;
  if (ms <= [a[0] doubleValue]) return a;
  for (NSUInteger i = 1; i < rows.count; ++i) {
    NSArray *b = rows[i];
    const double t = [a[0] doubleValue], next = [b[0] doubleValue];
    if (ms <= next) {
      NSMutableArray *result = [NSMutableArray arrayWithObject:@(ms)];
      for (NSUInteger j = 1; j < a.count; ++j) {
        const double from = [a[j] doubleValue], to = [b[j] doubleValue];
        [result addObject:@(from + (to - from) * ((ms - t) / (next - t)))];
      }
      return result;
    }
    a = b;
  }
  return a;
}

static double ease(double t) {
  t = std::clamp(t, 0., 1.);
  return t * t * (3 - 2 * t);
}

static NSArray *retarget(NSArray *next, double now, bool dock) {
  if (!timeline || now <= 0) return next;
  NSArray *from = sample(timeline, now);
  NSMutableArray *rows = [NSMutableArray array];
  if (now < 480) {
    // Before shrink, a ready notification has no effect on the approach or
    // rebound. Blend a changed viewport into those same poses during resize.
    if ([timeline.firstObject isEqual:next.firstObject]) return next;
    [rows addObject:from];
    for (NSArray *row in next) {
      const double at = [row[0] doubleValue];
      if (at <= now) continue;
      if (at >= now + 84) { [rows addObject:row]; continue; }
      NSArray *old = sample(timeline, at);
      NSMutableArray *blend = [NSMutableArray arrayWithObject:row[0]];
      for (NSUInteger j = 1; j < row.count; ++j) {
        const double v = [old[j] doubleValue];
        [blend addObject:@(v + ([row[j] doubleValue] - v) * ease((at - now) / 84))];
      }
      [rows addObject:blend];
    }
    return rows;
  }

  // A late sidebar, even after the central mark has come to rest, gets a
  // continuous tail. Preserve the incoming velocity where it points towards
  // the new target, with a monotone cubic and zero velocity at the endpoint.
  NSArray *prior = sample(timeline, now - 1), *target = next.lastObject;
  const double land = std::max(896., now + 240);
  const double end = dock ? land + 64 : std::max(960., land);
  const double fade = std::max(635., now);
  auto append = [&](double at) {
    NSMutableArray *row = [NSMutableArray arrayWithObject:@(at)];
    const double t = std::min(1., (at - now) / (land - now));
    for (NSUInteger i = 1; i < from.count; ++i) {
      const double x = [from[i] doubleValue], dx = [target[i] doubleValue] - x;
      double progress;
      if (i == 13 && dock) progress = ease((at - land + 25) / 89);
      else if (i >= 12 && !dock) progress = ease((at - fade) / std::max(220., 857. - fade));
      else {
        const double slope = dx == 0 ? 0 : std::clamp((x - [prior[i] doubleValue]) * (land - now) / dx, 0., 2.5);
        progress = ease(t) + slope * t * (1 - t) * (1 - t);
      }
      [row addObject:@(x + progress * dx)];
    }
    [rows addObject:row];
  };
  for (double at = now; at < land - .001; at += 8) append(at);
  append(land);
  for (double at = land + 8; at < end - .001; at += 8) append(at);
  if (end - land > .001) append(end);
  return rows;
}

static bool present(CALayer *host, NSDictionary *cfg) {
  if (!valid(cfg, host) || ([plan[@"ready"] boolValue] && ![cfg[@"ready"] boolValue])) {
    dismiss(@"error");
    return false;
  }
  const double now = scene ? elapsed() : 0;
  if (scene && now >= deadline) {
    dismiss();
    return true;
  }
  if ([plan isEqualToDictionary:cfg]) return true;
  const bool dark = [cfg[@"dark"] boolValue], dock = [cfg[@"rail"] boolValue];
  if (![plan[@"frames"] isEqual:cfg[@"frames"]])
    timeline = retarget(cfg[@"frames"], now * 1000, dock);
  plan = cfg;
  NSArray *rows = timeline;
  const double first = [rows.firstObject[0] doubleValue], last = [rows.lastObject[0] doubleValue];
  const double begin = origin + first / 1000, span = (last - first) / 1000;
  const double limit = [cfg[@"ready"] boolValue] ? last / 1000 : readyTimeout;
  const bool retime = !scene || deadline != limit;
  deadline = limit;
  Transaction tx;
  if (!scene) {
    scene = [CALayer layer];
    scene.name = @"Friend launch";
    scene.masksToBounds = YES;
    scene.zPosition = 1000;
    scene.speed = 0;
    scene.timeOffset = origin;
    [host addSublayer:scene];
  }
  if (retime || ![scene animationForKey:@"expiry"]) {
    // The model is always transparent. Even a lost ready or late cleanup
    // cannot keep artwork over the client's inputs once the motion ends.
    scene.opacity = 0;
    auto expiry = [CABasicAnimation animationWithKeyPath:@"opacity"];
    expiry.fromValue = @1;
    expiry.toValue = @1;
    expiry.beginTime = origin;
    expiry.duration = deadline;
    expiry.fillMode = kCAFillModeBackwards;
    expiry.removedOnCompletion = NO;
    [scene addAnimation:expiry forKey:@"expiry"];
  }
  scene.frame = host.bounds;
  scene.geometryFlipped = !host.contentsAreFlipped;
  const double dpr=[cfg[@"dpr"] doubleValue];
  const auto paper=rgb(dark?0x202020:0xffffff),ink=rgb(dark?0xe4efff:0x192c46),endInk=rgb(dark?0xf2f2f2:0x191919);
  CALayer *sheet=[CALayer layer],*cup=[CALayer layer];
  CAShapeLayer *label=[CAShapeLayer layer],*small=nil,*tall=nil;
  sheet.frame=scene.bounds;sheet.backgroundColor=paper;
  cup.bounds=CGRectMake(0,0,1024,1024);
  label.bounds=CGRectMake(0,0,[word().metrics[@"width"] doubleValue]+8,33);
  label.anchorPoint=CGPointMake(0,.5);label.path=word().path;label.fillColor=ink;
  label.contentsScale=std::clamp(dpr*[cfg[@"frames"][0][7] doubleValue],1.,32.);
  scene.sublayers=@[sheet,cup,label];
  auto svg=CGAffineTransformMake(-1,0,0,1,989,-18);
  svg=CGAffineTransformTranslate(svg,497,530);
  svg=CGAffineTransformRotate(svg,-13*M_PI/180);
  svg=CGAffineTransformTranslate(svg,-497,-530);
  auto shape=[&](CGPathRef p,CGColorRef fill,CGColorRef stroke,double width) {
    auto s=[CAShapeLayer layer];s.anchorPoint=CGPointZero;s.bounds=cup.bounds;s.path=p;s.contentsScale=1;
    s.fillColor=fill;s.strokeColor=stroke;s.lineWidth=width;s.lineCap=kCALineCapRound;s.lineJoin=kCALineJoinRound;
    [cup addSublayer:s]; return s;
  };
  #include "cup.inc"
  NSMutableArray *times=[NSMutableArray array];
  for (NSArray *r in rows) [times addObject:@(([r[0] doubleValue] - first) / (last - first))];
  auto animate=[&](CALayer *layer,NSString *key,auto value) {
    NSMutableArray *vs=[NSMutableArray arrayWithCapacity:rows.count];
    for(NSArray *r in rows) [vs addObject:value(r)];
    [layer setValue:vs.lastObject forKeyPath:key];
    CAKeyframeAnimation *a=[CAKeyframeAnimation animationWithKeyPath:key];
    a.beginTime=begin;a.duration=span;a.keyTimes=times;a.values=vs;a.calculationMode=kCAAnimationLinear;
    a.fillMode=kCAFillModeBackwards;
    [layer addAnimation:a forKey:key];
  };
  auto center=[](NSArray *r,int i){return [NSValue valueWithPoint:NSMakePoint([r[i] doubleValue],[r[i+1] doubleValue])];};
  auto drop=[&](NSArray *r,int i) {
    auto v=CGSizeApplyAffineTransform(CGSizeMake([r[i] doubleValue],[r[i+1] doubleValue]),svg);
    return [NSValue valueWithPoint:NSMakePoint(v.width,v.height)];
  };
  animate(cup,@"position",[&](NSArray *r){return center(r,1);});
  animate(cup,@"transform",[](NSArray *r){
    double scale=[r[4] doubleValue]/1024;
    auto t=CATransform3DMakeRotation([r[3] doubleValue]*M_PI/180,0,0,1);
    return [NSValue valueWithCATransform3D:CATransform3DScale(t,scale,scale,1)];
  });
  animate(label,@"position",[&](NSArray *r){return center(r,5);});
  animate(label,@"transform.scale",[](NSArray *r){return r[7];});
  animate(small,@"position",[&](NSArray *r){return drop(r,8);});
  animate(tall,@"position",[&](NSArray *r){return drop(r,10);});
  for(CALayer *l in @[cup,label]) animate(l,@"opacity",[](NSArray *r){return r[12];});
  animate(sheet,@"opacity",[](NSArray *r){return r[13];});
  if(dock) {
    auto color=[&](CAShapeLayer *l,NSString *key) {
      [l setValue:(__bridge id)endInk forKey:key];
      CAKeyframeAnimation *a=[CAKeyframeAnimation animationWithKeyPath:key];
      a.beginTime=begin;a.duration=span;a.calculationMode=kCAAnimationDiscrete;
      a.keyTimes=@[@0,@(1 - .064 / span),@1];a.values=@[(__bridge id)ink,(__bridge id)endInk,(__bridge id)endInk];
      [l addAnimation:a forKey:key];
    };
    color(label,@"fillColor");
    for(CAShapeLayer *s in cup.sublayers) {
      if(s.fillColor && CGColorEqualToColor(s.fillColor,ink)) color(s,@"fillColor");
      if(s.strokeColor && CGColorEqualToColor(s.strokeColor,ink)) color(s,@"strokeColor");
    }
  }
  if (retime) scheduleRemoval();
  return true;
}

static NSString *string(napi_env env, napi_value value, size_t limit) {
  size_t length = 0;
  if (!value || napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      !length || length > limit) return nil;
  std::vector<char> bytes(length + 1);
  if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &length) != napi_ok) return nil;
  return [[NSString alloc] initWithBytes:bytes.data() length:length encoding:NSUTF8StringEncoding];
}

static napi_value json(napi_env env, id obj) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nullptr];
  napi_value result = nullptr;
  if (data) napi_create_string_utf8(env, (const char *)data.bytes, data.length, &result);
  return result;
}

static bool matches(NSView *view, void *handle) {
  if ((__bridge void *)view == handle) return true;
  for (NSView *child in view.subviews) if (matches(child, handle)) return true;
  return false;
}

static NSView *lookup(napi_env env, napi_value value) {
  bool buffer = false;
  void *bytes = nullptr, *handle = nullptr;
  size_t size = 0;
  if (!value || napi_is_buffer(env, value, &buffer) != napi_ok || !buffer ||
      napi_get_buffer_info(env, value, &bytes, &size) != napi_ok || !bytes || size != sizeof(handle)) return nil;
  memcpy(&handle, bytes, size);
  if (!handle) return nil;
  // Electron returns NSView*. Compare only against live views; never message
  // the supplied pointer. Attach to the same window's existing root layer.
  for (NSWindow *window in NSApp.windows) {
    NSView *root = window.contentView;
    if (root && root.window == window && matches(root, handle)) return root;
  }
  return nil;
}

static bool attach(napi_env env, napi_value handle, NSDictionary *cfg) {
  if (mounted) return false;
  NSView *view = lookup(env, handle);
  if (!view.layer || NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion ||
      !number(cfg[@"dpr"]) || fabs(view.window.backingScaleFactor - [cfg[@"dpr"] doubleValue]) > .001 ||
      !present(view.layer, cfg)) return false;
  mounted = true;
  content = view;
  motionObserver = [NSWorkspace.sharedWorkspace.notificationCenter
    addObserverForName:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification
    object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *) {
      if (NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) dismiss(@"reduced-motion");
    }];
  closeObserver = [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillCloseNotification
    object:view.window queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *) { dismiss(@"error"); }];
  return true;
}

static napi_value status(napi_env env, bool ok) {
  if (scene && elapsed() >= deadline) dismiss();
  const double time = elapsed();
  NSMutableDictionary *result = [@{@"ok":@(ok), @"active":@(scene != nil),
    @"elapsedMs":@(time * 1000), @"remainingMs":@(scene ? (deadline - time) * 1000 : 0),
    @"playing":@(scene.speed != 0)} mutableCopy];
  if (!scene && reason) result[@"reason"] = reason;
  return json(env, result);
}

static napi_value invoke(napi_env env, napi_callback_info info) {
  @autoreleasepool { @try {
    size_t argc = 3;
    napi_value argv[3] = {};
    if (!NSThread.isMainThread || napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok)
      return json(env, @{@"ok":@NO});
    NSString *cmd = string(env, argv[0], 16);
    if (argc == 1 && [cmd isEqual:@"ink"]) return json(env, word().metrics);
    NSView *view = content;
    if (scene && (!view.window || !scene.superlayer || view.layer != scene.superlayer))
      dismiss(@"error");
    if (scene && elapsed() >= deadline) dismiss();
    if (argc == 1) {
      if ([cmd isEqual:@"status"]) return status(env, true);
      if ([cmd isEqual:@"dismiss"]) {
        dismiss();
        return status(env, true);
      }
      if ([cmd isEqual:@"show"] || [cmd isEqual:@"pause"]) {
        visible([cmd isEqual:@"show"]);
        return status(env, scene != nil);
      }
    }
    const bool mount = argc == 3 && [cmd isEqual:@"mount"];
    if (mount || (argc == 2 && [cmd isEqual:@"update"] && scene)) {
      NSData *data = [string(env, argv[1], 262144) dataUsingEncoding:NSUTF8StringEncoding];
      NSDictionary *cfg = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr] : nil;
      if ([cfg isKindOfClass:NSDictionary.class]) {
        if (mount) return status(env, attach(env, argv[2], cfg));
        if (number(cfg[@"dpr"]) && [cfg[@"dpr"] doubleValue] >= 1 && [cfg[@"dpr"] doubleValue] <= 4) {
          // A screen-change event can precede Electron's scale-factor update.
          const double backing = view.window.backingScaleFactor;
          if (fabs(backing - [cfg[@"dpr"] doubleValue]) > .001) {
            NSMutableDictionary *adjusted = [cfg mutableCopy];
            adjusted[@"dpr"] = @(backing);
            cfg = adjusted;
          }
          return status(env, present(scene.superlayer, cfg));
        }
      }
      if (!mount) dismiss(@"error");
    }
    return status(env, false);
  } @catch (NSException *) {
    dismiss(@"error");
    return status(env, false);
  }}
}
} // namespace

NAPI_MODULE_INIT() {
  (void)exports;
  napi_value function = nullptr;
  if (NSThread.isMainThread && napi_add_env_cleanup_hook(env, [](void *) {
        @autoreleasepool { dismiss(); }
      }, nullptr) != napi_ok) return nullptr;
  if (napi_create_function(env, "friendLaunch", NAPI_AUTO_LENGTH, invoke, nullptr, &function) != napi_ok)
    return nullptr;
  return function;
}
