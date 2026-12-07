import 'package:flutter/material.dart';

enum CompanionSymbol { pillow, dreamJournal }

/// Shared 24-unit line art. Color and size follow the surrounding IconTheme.
class CompanionIcon extends StatelessWidget {
  const CompanionIcon(this.symbol, {super.key});
  final CompanionSymbol symbol;
  @override
  Widget build(BuildContext context) {
    final theme = IconTheme.of(context);
    final color = (theme.color ?? Colors.white).withValues(
      alpha: theme.opacity ?? 1,
    );
    return SizedBox.square(
      dimension: theme.size ?? 24,
      child: CustomPaint(painter: _CompanionPainter(symbol, color)),
    );
  }
}

class _CompanionPainter extends CustomPainter {
  const _CompanionPainter(this.symbol, this.color);
  final CompanionSymbol symbol;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 24, size.height / 24);
    final pen = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.7
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    if (symbol == CompanionSymbol.pillow) {
      canvas.drawPath(
        Path()
          ..moveTo(3, 5)
          ..quadraticBezierTo(12, 7, 21, 5)
          ..quadraticBezierTo(19, 12, 21, 19)
          ..quadraticBezierTo(12, 17, 3, 19)
          ..quadraticBezierTo(5, 12, 3, 5)
          ..close(),
        pen,
      );
      canvas.drawPath(
        Path()
          ..moveTo(6, 8)
          ..lineTo(7, 9)
          ..moveTo(18, 16)
          ..lineTo(17, 15),
        pen,
      );
    } else {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          const Rect.fromLTRB(4, 3, 20, 21),
          const Radius.circular(2),
        ),
        pen,
      );
      canvas.drawLine(const Offset(7, 3), const Offset(7, 21), pen);
      canvas.drawPath(
        Path()
          ..moveTo(13.5, 6.5)
          ..lineTo(14.6, 9)
          ..lineTo(17.3, 9.3)
          ..lineTo(15.3, 11.1)
          ..lineTo(15.8, 13.8)
          ..lineTo(13.5, 12.4)
          ..lineTo(11.2, 13.8)
          ..lineTo(11.7, 11.1)
          ..lineTo(9.7, 9.3)
          ..lineTo(12.4, 9)
          ..close(),
        pen,
      );
      canvas.drawLine(const Offset(10.5, 17), const Offset(17, 17), pen);
    }
  }

  @override
  bool shouldRepaint(covariant _CompanionPainter oldDelegate) =>
      symbol != oldDelegate.symbol || color != oldDelegate.color;
}
