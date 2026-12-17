import 'dart:convert';
import 'package:http/http.dart' as http;

class OrderService {
  Future<double> total(String id) async {
    final res = await http.get(Uri.parse('https://api.example.com/api/orders/$id'));
    return jsonDecode(res.body)['total'] as double;
  }
}
