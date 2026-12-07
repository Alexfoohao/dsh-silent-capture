// 最小 Qt 抓图夹具 —— 只为验证 silent-capture 的 qt 路线本身。
//
// 存在的理由：真实 Qt 应用是活的应用，会被它自己的改动弄坏（某个 QML 报错之后
// 就整条路线抓不出图）。那会让我们分不清「插件坏了」还是「目标坏了」。
// 这个夹具不依赖任何活项目，只做一件事：显示一个可辨识的画面，用 grabToImage 存成 png。
//
// 行为和常见的 Qt 抓图开关一致：--grab-prefix <目录> [--grab-no-focus]
// 出图后自动退出，方便脚本等它。

#include <QGuiApplication>
#include <QCommandLineParser>
#include <QTimer>
#include <QQuickView>
#include <QQuickItem>
#include <QQuickItemGrabResult>
#include <QQmlEngine>
#include <QQmlContext>
#include <QUrl>
#include <QDir>
#include <QFileInfo>
#include <QDebug>

int main(int argc, char *argv[])
{
    QGuiApplication app(argc, argv);
    app.setApplicationName("silent-capture-qt-fixture");

    QCommandLineParser parser;
    parser.addHelpOption();
    QCommandLineOption prefixOpt("grab-prefix", "Directory to write the grabbed png into.", "dir");
    QCommandLineOption noFocusOpt("grab-no-focus", "Do not try to activate the window.");
    QCommandLineOption delayOpt("grab-delay", "Milliseconds to wait before grabbing.", "ms", "600");
    parser.addOption(prefixOpt);
    parser.addOption(noFocusOpt);
    parser.addOption(delayOpt);
    parser.process(app);

    const QString prefix = parser.value(prefixOpt);
    if (prefix.isEmpty()) {
        qWarning() << "fixture: --grab-prefix is required";
        return 2;
    }
    const int delay = parser.value(delayOpt).toInt();

    QDir().mkpath(prefix);

    QQuickView view;
    view.setResizeMode(QQuickView::SizeRootObjectToView);
    view.setColor(QColor("#0f172a"));
    view.resize(900, 620);

    // 画面里放几个一眼能认的东西：中文、渐变、色块、当前时间。
    // 抓出来是白屏或者抓错了图，肉眼立刻能看出。
    const QString qml = QStringLiteral(R"QML(
import QtQuick 2.15

Rectangle {
    id: root
    width: 900; height: 620
    gradient: Gradient {
        GradientStop { position: 0.0; color: "#1e3a8a" }
        GradientStop { position: 1.0; color: "#7c3aed" }
    }

    Column {
        x: 56; y: 56; spacing: 22

        Text {
            text: "Qt 静默抓图夹具"
            color: "white"
            font.pixelSize: 46
            font.bold: true
        }
        Text {
            text: "grabToImage · 窗口已在屏幕外"
            color: "#c7d2fe"
            font.pixelSize: 22
        }

        Row {
            spacing: 14
            Repeater {
                model: ["#ef4444", "#f59e0b", "#10b981", "#06b6d4", "#8b5cf6"]
                Rectangle {
                    width: 96; height: 96; radius: 14
                    color: modelData
                }
            }
        }

        Rectangle {
            width: 520; height: 90; radius: 12
            color: "#111827"
            Text {
                anchors.centerIn: parent
                text: "时间戳 %1".arg(Qt.formatTime(new Date(), "hh:mm:ss"))
                color: "#67e8f9"
                font.pixelSize: 24
            }
        }
    }
}
)QML");

    QQmlEngine engine;
    QQmlComponent component(&engine);
    component.setData(qml.toUtf8(), QUrl("qrc:/fixture.qml"));
    QObject *obj = component.create();
    if (!obj) {
        qWarning() << "fixture: qml failed:" << component.errorString();
        return 3;
    }
    QQuickItem *item = qobject_cast<QQuickItem *>(obj);
    if (!item) {
        qWarning() << "fixture: root is not a QQuickItem";
        return 3;
    }
    item->setParentItem(view.contentItem());
    item->setWidth(view.width());
    item->setHeight(view.height());

    view.show();

    const QString outFile = QDir(prefix).filePath(
        QStringLiteral("fixture-%1.png").arg(QDateTime::currentMSecsSinceEpoch()));

    QTimer::singleShot(delay, &view, [&view, &app, item, outFile]() {
        QSharedPointer<QQuickItemGrabResult> grab = item->grabToImage();
        if (!grab) {
            qWarning() << "fixture: grabToImage returned null (window not visible?)";
            app.exit(4);
            return;
        }
        QObject::connect(grab.data(), &QQuickItemGrabResult::ready, [&app, grab, outFile]() {
            if (grab->saveToFile(outFile)) {
                qInfo() << "fixture: wrote" << outFile;
                app.exit(0);
            } else {
                qWarning() << "fixture: saveToFile failed" << outFile;
                app.exit(5);
            }
        });
    });

    return app.exec();
}
